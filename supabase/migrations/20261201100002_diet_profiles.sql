-- Optional account consent, separate from all shared dinner and scheduling data.
create table public.meal_diet_profiles (
  account text primary key,
  tags text[] not null default '{}' check (
    cardinality(tags)<=9 and array_position(tags,null) is null and
    tags <@ array['vegetarian','vegan','pescatarian','halal','kosher','gluten-free','dairy-free','nut-allergy','shellfish-allergy']::text[]),
  note text not null default '' check(length(note)<=200),
  consent_version integer not null check(consent_version=1),
  consented_at timestamptz not null, updated_at timestamptz not null default now()
);
alter table public.meal_diet_profiles enable row level security;
revoke all on public.meal_diet_profiles from public,anon,authenticated;
grant all on public.meal_diet_profiles to service_role;

alter function public.meal_social_action(text,text,text,jsonb) rename to meal_social_before_diet_profiles;
create function public.meal_social_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p public.meal_plans; terms text[]; result jsonb;
  unavailable constant jsonb:='{"error":"unavailable"}';
begin
  if operation not in ('diet-get','diet-save','diet-remove','dinner-diets') then
    if operation like 'diet-%' or operation like 'dinner-diet%' then return unavailable; end if;
    return public.meal_social_before_diet_profiles(actor,actor_name,operation,payload);
  end if;
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if actor is null or btrim(actor)='' or jsonb_typeof(payload) is distinct from 'object' then return unavailable; end if;
  if operation='dinner-diets' then
    -- Every denied lookup is the same empty array, including unknown dinners.
    select * into p from public.meal_plans where id=(payload->>'mealId')::uuid;
    if not found or public.dinner_social_actor(p.owner)<>actor or
      coalesce(p.details->>'cancelled','false')='true' or public.meal_scheduling_ended(p.details) then return '[]'; end if;
    -- Scheduling's legacy predicate requires a restaurant; diet consent expires
    -- at the end of a selected time even while the restaurant is undecided.
    if coalesce(p.details->>'selectedTime','')<>'' and
      (p.details->>'selectedTime')::timestamptz + make_interval(mins=>coalesce((p.details->>'duration')::int,90))<=now() then return '[]'; end if;
    select coalesce(jsonb_agg(jsonb_build_object('name',m.name,'tags',d.tags,'note',d.note) order by m.name,m.account),'[]')
      into result from (
        select distinct on (public.dinner_social_actor(account)) public.dinner_social_actor(account) account,display_name as name
        from public.meal_plan_members where meal_id=p.id
        order by public.dinner_social_actor(account), (account=public.dinner_social_actor(account)) desc,account
      ) m join public.meal_diet_profiles d on d.account=m.account
      where m.account<>actor and not public.dinner_pair_blocked(actor,m.account);
    return result;
  elsif operation='diet-remove' then
    delete from public.meal_diet_profiles where account=actor;
    return '{"ok":true}';
  elsif operation='diet-save' then
    if jsonb_typeof(payload->'tags') is distinct from 'array' or jsonb_array_length(payload->'tags')>9 or
      jsonb_typeof(payload->'note') is distinct from 'string' or length(payload->>'note')>200 or
      payload->'consentVersion' is distinct from '1'::jsonb then return unavailable; end if;
    if exists(select 1 from jsonb_array_elements(payload->'tags') t where jsonb_typeof(t)<>'string') then return unavailable; end if;
    select array_agg(t) into terms from jsonb_array_elements_text(payload->'tags') t;
    terms:=coalesce(terms,'{}');
    if not terms <@ array['vegetarian','vegan','pescatarian','halal','kosher','gluten-free','dairy-free','nut-allergy','shellfish-allergy']::text[] or
      cardinality(terms)<>(select count(distinct t) from unnest(terms) t) then return unavailable; end if;
    insert into public.meal_diet_profiles as d(account,tags,note,consent_version,consented_at)
      values(actor,terms,payload->>'note',1,now()) on conflict(account) do update
      set tags=excluded.tags,note=excluded.note,consent_version=1,consented_at=now(),updated_at=now();
  end if;
  return jsonb_build_object('diet',(select jsonb_build_object('tags',tags,'note',note)
    from public.meal_diet_profiles where account=actor));
exception when invalid_text_representation or datetime_field_overflow then
  if operation='dinner-diets' then return '[]'; end if;
  return unavailable;
end $$;
revoke all on function public.meal_social_before_diet_profiles(text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.meal_social_before_diet_profiles(text,text,text,jsonb) to service_role;
revoke all on function public.meal_social_action(text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.meal_social_action(text,text,text,jsonb) to service_role;

-- Carry consent across a verified account link. The latest explicit save wins.
create function public.meal_diet_profiles_rekey() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform public.dinner_social_lock();
  insert into public.meal_diet_profiles as d(account,tags,note,consent_version,consented_at,updated_at)
    select new.google_sub,tags,note,consent_version,consented_at,updated_at
    from public.meal_diet_profiles where account='microsoft:'||new.microsoft_sub
    on conflict(account) do update set tags=excluded.tags,note=excluded.note,
      consent_version=excluded.consent_version,consented_at=excluded.consented_at,updated_at=excluded.updated_at
      where excluded.updated_at>d.updated_at;
  delete from public.meal_diet_profiles where account='microsoft:'||new.microsoft_sub;
  return new;
end $$;
create trigger meal_diet_profiles_rekey after insert on public.meal_microsoft_links
  for each row execute function public.meal_diet_profiles_rekey();
revoke all on function public.meal_diet_profiles_rekey() from public,anon,authenticated;
grant execute on function public.meal_diet_profiles_rekey() to service_role;
