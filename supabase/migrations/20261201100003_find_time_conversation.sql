-- Host-only preferences and conversation; never merge these into plan details.
create table public.meal_agent_preferences (
  meal_id uuid primary key references public.meal_plans(id) on delete cascade,
  owner text not null, text text not null check(length(text)<=200),
  constraints jsonb not null check(jsonb_typeof(constraints)='array' and jsonb_array_length(constraints) between 1 and 10),
  updated_at timestamptz not null default now()
);
create table public.meal_agent_tries (
  id uuid primary key default gen_random_uuid(),
  meal_id uuid not null references public.meal_plans(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp(),
  request jsonb not null, status text not null check(status in ('checking','works','none','stale')),
  proposed_time timestamptz, reasons jsonb not null default '[]', options_hash text not null,
  check(status='works' or (proposed_time is null and reasons='[]'::jsonb))
);
create index meal_agent_tries_recent on public.meal_agent_tries(meal_id,created_at desc,id);
alter table public.meal_agent_preferences enable row level security;
alter table public.meal_agent_tries enable row level security;
revoke all on public.meal_agent_preferences,public.meal_agent_tries from public,anon,authenticated;
grant all on public.meal_agent_preferences,public.meal_agent_tries to service_role;

-- Preserve the original two-argument counting contract for existing service
-- callers. The edge uses read_only=true, then reserves quota after filtering.
alter function public.meal_agent_begin(uuid,text) rename to meal_agent_begin_before_find_time;
create function public.meal_agent_begin(meal uuid, actor text, read_only boolean) returns jsonb
language plpgsql set search_path='' as $$
declare p public.meal_plans; r public.meal_agent_results; today date; participants jsonb;
begin
  actor:=public.dinner_social_actor(actor);
  select * into p from public.meal_plans where id=meal for update;
  if not found or actor is null or public.dinner_social_actor(p.owner)<>actor then return jsonb_build_object('error','unavailable'); end if;
  p.owner:=public.dinner_social_actor(p.owner);
  if public.meal_scheduling_ended(p.details) then return jsonb_build_object('error','unavailable'); end if;
  select jsonb_agg(jsonb_build_object('memberRef',account,'times',coalesce(response->'times','[]'::jsonb)) order by account)
    into participants from (
      select distinct on (account) account,response from (
        select p.owner account, m.response,0 priority from (select 1) seed
          left join public.meal_plan_members m on m.meal_id=meal and m.account=p.owner
        union all
        select coalesce(l.google_sub,m.account),m.response,case when l.google_sub is null then 1 else 2 end
          from public.meal_plan_members m left join public.meal_microsoft_links l on 'microsoft:'||l.microsoft_sub=m.account
          where m.meal_id=meal
      ) roster order by account,priority
    ) roster;
  -- Waiting is not a run. Use the same canonical roster as the matcher.
  if jsonb_array_length(participants)<3 then return jsonb_build_object('status','waiting'); end if;
  insert into public.meal_agent_results(meal_id) values(meal) on conflict do nothing;
  select * into r from public.meal_agent_results where meal_id=meal;
  if not read_only then
    today:=(clock_timestamp() at time zone 'UTC')::date;
    update public.meal_agent_results set runs_on=today,
      runs_count=case when runs_on=today then runs_count+1 else 1 end
      where meal_id=meal and (runs_on is distinct from today or runs_count<6) returning * into r;
    if not found then return jsonb_build_object('error','agent_limit'); end if;
  end if;
  return jsonb_build_object('input_rev',r.input_rev,'times',p.details->'times','duration',p.details->'duration',
    'timeZone',p.details->'timeZone','owner',p.owner,'participants',participants,
    'checkedAt',clock_timestamp(),'constraints',coalesce((select constraints from public.meal_agent_preferences where meal_id=meal),'[]'::jsonb),
    'preferenceText',coalesce((select text from public.meal_agent_preferences where meal_id=meal),''));
end $$;

create function public.meal_agent_begin(meal uuid, actor text) returns jsonb
language plpgsql set search_path='' as $$
declare result jsonb;
begin
  actor:=public.dinner_social_actor(actor);
  result:=public.meal_agent_begin_before_find_time(meal,actor);
  if result->>'error'='forbidden' then return '{"error":"unavailable"}'; end if;
  if result ? 'error' or result->>'status'='waiting' then return result; end if;
  return result || jsonb_build_object('constraints',coalesce((select constraints from public.meal_agent_preferences where meal_id=meal),'[]'::jsonb),
    'preferenceText',coalesce((select text from public.meal_agent_preferences where meal_id=meal),''));
end $$;

-- Lock and compare the input revision before consuming shared daily quota.
-- A pending try is written in the same transaction, even if a provider fails.
create function public.meal_agent_count(meal uuid, actor text, rev bigint, request jsonb, options_hash text)
returns jsonb language plpgsql set search_path='' as $$
declare p public.meal_plans; r public.meal_agent_results; today date; try_id uuid;
begin
  actor:=public.dinner_social_actor(actor);
  select * into p from public.meal_plans where id=meal for update;
  if not found or actor is null or public.dinner_social_actor(p.owner)<>actor then return '{"error":"unavailable"}'; end if;
  select * into r from public.meal_agent_results where meal_id=meal for update;
  if not found or r.input_rev<>rev or public.meal_scheduling_ended(p.details) or
    options_hash is distinct from public.meal_agent_options_hash(p.details) then return '{"error":"stale"}'; end if;
  today:=(clock_timestamp() at time zone 'UTC')::date;
  update public.meal_agent_results set runs_on=today,runs_count=case when runs_on=today then runs_count+1 else 1 end
    where meal_id=meal and (runs_on is distinct from today or runs_count<6);
  if not found then return '{"error":"agent_limit"}'; end if;
  insert into public.meal_agent_tries(meal_id,request,status,options_hash) values(meal,request,'checking',options_hash) returning id into try_id;
  return jsonb_build_object('tryId',try_id);
end $$;

create function public.meal_agent_finish(meal uuid, actor text, rev bigint, try_id uuid, status text, proposed_time timestamptz, reasons jsonb, options_hash text)
returns jsonb language plpgsql set search_path='' as $$
declare p public.meal_plans; result jsonb;
begin
  actor:=public.dinner_social_actor(actor);
  select * into p from public.meal_plans where id=meal for update;
  if not found or actor is null or public.dinner_social_actor(p.owner)<>actor then return '{"error":"unavailable"}'; end if;
  if not exists(select 1 from public.meal_agent_tries t where t.id=try_id and t.meal_id=meal and t.status='checking' and t.options_hash=meal_agent_finish.options_hash) then return '{"error":"unavailable"}'; end if;
  -- Legacy save remains the authority for results and option/revision checks.
  result:=public.meal_agent_save(meal,p.owner,rev,status,proposed_time,options_hash);
  if result ? 'error' then
    update public.meal_agent_tries set status='stale' where id=try_id;
    return result;
  end if;
  update public.meal_agent_tries set status=meal_agent_finish.status,proposed_time=meal_agent_finish.proposed_time,
    reasons=case when meal_agent_finish.status='works' then meal_agent_finish.reasons else '[]'::jsonb end where id=try_id;
  return result;
end $$;

alter function public.meal_social_action(text,text,text,jsonb) rename to meal_social_before_find_time;
create function public.meal_social_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p public.meal_plans; pref jsonb; tries jsonb; t public.meal_agent_tries; rev bigint; hash text;
  unavailable constant jsonb:='{"error":"unavailable"}';
begin
  if operation not in ('agent-preferences-get','agent-preferences-set','agent-preferences-clear','agent-tries','agent-try-select') then
    if operation like 'agent-%' then return unavailable; end if;
    return public.meal_social_before_find_time(actor,actor_name,operation,payload);
  end if;
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if actor is null or btrim(actor)='' or jsonb_typeof(payload) is distinct from 'object' then return unavailable; end if;
  select * into p from public.meal_plans where id=(payload->>'id')::uuid for update;
  if not found or public.dinner_social_actor(p.owner)<>actor then return unavailable; end if;
  -- Retained history is readable until the scheduling purge; ended dinners cannot write.
  if operation in ('agent-preferences-set','agent-preferences-clear','agent-try-select') and public.meal_scheduling_ended(p.details) then return unavailable; end if;
  if operation='agent-preferences-clear' then
    delete from public.meal_agent_preferences where meal_id=p.id;
    perform public.meal_agent_invalidate(p.id);
  elsif operation='agent-preferences-set' then
    if jsonb_typeof(payload->'text') is distinct from 'string' or length(payload->>'text')>200 or
      jsonb_typeof(payload->'constraints') is distinct from 'array' then return unavailable; end if;
    if jsonb_array_length(payload->'constraints') not between 1 and 10 then return unavailable; end if;
    insert into public.meal_agent_preferences(meal_id,owner,text,constraints) values(p.id,actor,payload->>'text',payload->'constraints')
      on conflict(meal_id) do update set owner=excluded.owner,text=excluded.text,constraints=excluded.constraints,updated_at=now();
    perform public.meal_agent_invalidate(p.id);
  elsif operation='agent-try-select' then
    select * into t from public.meal_agent_tries where id=(payload->>'tryId')::uuid and meal_id=p.id;
    if not found or t.status<>'works' or t.options_hash is distinct from public.meal_agent_options_hash(p.details) or
      not exists(select 1 from jsonb_array_elements_text(p.details->'times') v where v::timestamptz=t.proposed_time) then return unavailable; end if;
    select input_rev into rev from public.meal_agent_results where meal_id=p.id;
    if rev is null then return unavailable; end if;
    return public.meal_agent_save(p.id,p.owner,rev,'works',t.proposed_time,t.options_hash);
  end if;
  select jsonb_build_object('text',text,'constraints',constraints) into pref from public.meal_agent_preferences where meal_id=p.id;
  hash:=public.meal_agent_options_hash(p.details);
  select coalesce(jsonb_agg(jsonb_build_object('id',h.id,'createdAt',h.created_at,'request',h.request,'status',h.status,
    'proposedTime',case when h.proposed_time is not null then to_char(h.proposed_time at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end,
    'reasons',h.reasons,'optionsVersion',h.options_hash,'optionsChanged',h.options_hash is distinct from hash,
    'canApprove',h.status='works' and h.options_hash=hash and exists(select 1 from jsonb_array_elements_text(p.details->'times') v where v::timestamptz=h.proposed_time)) order by h.created_at desc,h.id),'[]') into tries
    from (select * from public.meal_agent_tries where meal_id=p.id order by created_at desc,id limit 20) h;
  return jsonb_build_object('preferences',pref,'tries',tries);
exception when invalid_text_representation or datetime_field_overflow then return unavailable;
end $$;

alter function public.purge_meal_scheduling_data(timestamptz,uuid) rename to purge_meal_scheduling_before_find_time;
create function public.purge_meal_scheduling_data(at_time timestamptz default now(), target uuid default null) returns void
language plpgsql set search_path='' as $$
declare p public.meal_plans;
begin
  perform public.purge_meal_scheduling_before_find_time(at_time,target);
  for p in select * from public.meal_plans where (target is null or id=target) and public.meal_scheduling_ended(details,at_time)
    and (details->>'cancelled'='true' or nullif(details->>'selectedTime','')::timestamptz+make_interval(mins=>(details->>'duration')::int)+interval '30 days'<=at_time)
    order by id for update skip locked loop
    delete from public.meal_agent_preferences where meal_id=p.id;
    delete from public.meal_agent_tries where meal_id=p.id;
  end loop;
end $$;

revoke all on function public.meal_agent_begin_before_find_time(uuid,text) from public,anon,authenticated;
grant execute on function public.meal_agent_begin_before_find_time(uuid,text) to service_role;

revoke all on function public.meal_agent_begin(uuid,text) from public,anon,authenticated;
grant execute on function public.meal_agent_begin(uuid,text) to service_role;

revoke all on function public.meal_agent_begin(uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.meal_agent_begin(uuid,text,boolean) to service_role;

revoke all on function public.meal_agent_count(uuid,text,bigint,jsonb,text) from public,anon,authenticated;
grant execute on function public.meal_agent_count(uuid,text,bigint,jsonb,text) to service_role;

revoke all on function public.meal_agent_finish(uuid,text,bigint,uuid,text,timestamptz,jsonb,text) from public,anon,authenticated;
grant execute on function public.meal_agent_finish(uuid,text,bigint,uuid,text,timestamptz,jsonb,text) to service_role;

revoke all on function public.meal_social_before_find_time(text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.meal_social_before_find_time(text,text,text,jsonb) to service_role;

revoke all on function public.meal_social_action(text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.meal_social_action(text,text,text,jsonb) to service_role;

revoke all on function public.purge_meal_scheduling_before_find_time(timestamptz,uuid) from public,anon,authenticated;
grant execute on function public.purge_meal_scheduling_before_find_time(timestamptz,uuid) to service_role;

revoke all on function public.purge_meal_scheduling_data(timestamptz,uuid) from public,anon,authenticated;
grant execute on function public.purge_meal_scheduling_data(timestamptz,uuid) to service_role;
