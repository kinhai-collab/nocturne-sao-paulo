-- In-app only. Copy snapshots never contain a roster or scheduling inputs.
create table public.dinner_notifications (
  id uuid primary key default gen_random_uuid(), recipient text not null,
  kind text not null check(kind in ('invited','plan_set','time_changed','place_changed','cancelled','reminder','suggestions','suggestions_expiring')),
  meal_id uuid references public.meal_plans(id) on delete cascade,
  snapshot jsonb not null check(jsonb_typeof(snapshot)='object' and
    snapshot - array['title','hostFirstName','time','restaurant','timeZone']::text[] = '{}'::jsonb),
  created_at timestamptz not null default clock_timestamp(), read_at timestamptz,
  dedupe_key text not null, unique(recipient,dedupe_key)
);
create index dinner_notifications_recipient on public.dinner_notifications(recipient,created_at desc,id);
alter table public.dinner_notifications enable row level security;
revoke all on public.dinner_notifications from public,anon,authenticated;
grant all on public.dinner_notifications to service_role;

-- Extend the existing social retention path (already called by app RPCs), and
-- also run it on notification list/count loads. No scheduler is introduced.
alter function public.dinner_social_prune() rename to dinner_social_prune_before_notifications;
create function public.dinner_social_prune() returns void
language plpgsql set search_path='' as $$
begin
  perform public.dinner_social_prune_before_notifications();
  delete from public.dinner_notifications where created_at<=now()-interval '60 days';
end $$;

-- A dinner's first final plan stays first even after clearing/reselecting fields
-- or after the corresponding notification has expired. Existing plans are quiet.
alter table public.meal_plans add column notification_plan_set_at timestamptz;
update public.meal_plans set notification_plan_set_at=now()
  where nullif(details->>'selectedTime','') is not null and nullif(details->>'restaurant','') is not null;

create function public.dinner_notification_snapshot(d jsonb, k text) returns jsonb
language sql immutable set search_path='' as $$
  select case
    when k in ('suggestions','suggestions_expiring') then '{}'::jsonb
    when k in ('invited','cancelled') then jsonb_build_object('title',d->>'title',
      'hostFirstName',split_part(coalesce(nullif(btrim(regexp_replace(d->>'hostName','[[:space:]]+',' ','g')),''),'Your host'),' ',1))
    when k='place_changed' then jsonb_build_object('title',d->>'title','restaurant',d->>'restaurant')
    when k='time_changed' then jsonb_build_object('title',d->>'title','time',d->>'selectedTime','timeZone',coalesce(d->>'timeZone','UTC'))
    else jsonb_build_object('title',d->>'title','time',d->>'selectedTime',
      'timeZone',coalesce(d->>'timeZone','UTC'),'restaurant',d->>'restaurant') end
$$;

create function public.dinner_notification_members(meal uuid, who text, k text, d jsonb, event_key text) returns void
language sql set search_path='' as $$
  insert into public.dinner_notifications(recipient,kind,meal_id,snapshot,dedupe_key)
    select distinct public.dinner_social_actor(m.account),k,meal,public.dinner_notification_snapshot(d,k),event_key
    from public.meal_plan_members m join public.meal_plans p on p.id=m.meal_id
    where m.meal_id=meal and public.dinner_social_actor(m.account)<>public.dinner_social_actor(who)
      and public.dinner_social_actor(m.account)<>public.dinner_social_actor(p.owner)
      and not public.dinner_pair_blocked(m.account,p.owner)
      and not public.dinner_pair_blocked(m.account,who)
    on conflict(recipient,dedupe_key) do nothing
$$;

create function public.dinner_notification_plan_first() returns trigger
language plpgsql set search_path='' as $$
begin
  if tg_op='UPDATE' then new.notification_plan_set_at:=old.notification_plan_set_at; end if;
  if new.notification_plan_set_at is null and nullif(new.details->>'selectedTime','') is not null
    and nullif(new.details->>'restaurant','') is not null then new.notification_plan_set_at:=clock_timestamp(); end if;
  return new;
end $$;
create trigger dinner_notification_plan_first before insert or update of details on public.meal_plans
  for each row execute function public.dinner_notification_plan_first();

create function public.dinner_notification_plan_changed() returns trigger
language plpgsql set search_path='' as $$
declare k text; event_key text;
begin
  if tg_op='INSERT' then return new; end if; -- No members yet; invitations have their own hook.
  if coalesce(old.details->>'cancelled','false')='true' then return new; end if;
  event_key:=new.id::text||':'||new.version::text;
  if new.details->>'cancelled'='true' then
    perform public.dinner_notification_members(new.id,new.owner,'cancelled',new.details,'cancelled:'||new.id);
    return new;
  end if;
  if old.notification_plan_set_at is null and new.notification_plan_set_at is not null then
    perform public.dinner_notification_members(new.id,new.owner,'plan_set',new.details,'plan_set:'||new.id);
  end if;
  foreach k in array array['time_changed','place_changed'] loop
    if (k='time_changed' and nullif(old.details->>'selectedTime','') is not null
      and nullif(new.details->>'selectedTime','') is not null and old.details->>'selectedTime' is distinct from new.details->>'selectedTime')
      or (k='place_changed' and nullif(old.details->>'restaurant','') is not null
      and nullif(new.details->>'restaurant','') is not null and old.details->>'restaurant' is distinct from new.details->>'restaurant') then
      perform public.dinner_notification_members(new.id,new.owner,k,new.details,k||':'||event_key);
    end if;
  end loop;
  return new;
end $$;
create trigger dinner_notification_plan_changed after insert or update of details on public.meal_plans
  for each row execute function public.dinner_notification_plan_changed();

create function public.dinner_notification_invited() returns trigger
language plpgsql set search_path='' as $$
declare p public.meal_plans;
begin
  if new.state<>'invited' then return new; end if;
  if tg_op='UPDATE' then if old.state='invited' then return new; end if; end if;
  select * into p from public.meal_plans where id=new.meal_id;
  if public.dinner_social_open(p.details) and public.dinner_social_actor(new.target_account)<>public.dinner_social_actor(p.owner)
    and not public.dinner_pair_blocked(new.target_account,p.owner)
    and (new.expires_at is null or new.expires_at>now()) then
    insert into public.dinner_notifications(recipient,kind,meal_id,snapshot,dedupe_key)
      values(public.dinner_social_actor(new.target_account),'invited',p.id,
        public.dinner_notification_snapshot(p.details,'invited'),'invited:'||p.id) on conflict do nothing;
  end if;
  return new;
end $$;
create trigger dinner_notification_invited after insert or update of state on public.dinner_invitation_targets
  for each row execute function public.dinner_notification_invited();

-- INSERT only: another person's confirm/dismiss (UPDATE) cannot create a notice.
create function public.dinner_notification_suggestion_created() returns trigger
language plpgsql set search_path='' as $$
declare c public.dinner_connections; who text;
begin
  select * into c from public.dinner_connections where id=new.connection_id;
  if c.state<>'pending' or new.expires_at<=now() or public.dinner_pair_blocked(c.account_a,c.account_b)
    or exists(select 1 from public.dinner_suggestion_optouts where account in(c.account_a,c.account_b)) then return new; end if;
  foreach who in array array[c.account_a,c.account_b] loop
    if (who=c.account_a and new.dismissed_a_at is null and c.acknowledged_a_at is null)
      or (who=c.account_b and new.dismissed_b_at is null and c.acknowledged_b_at is null) then
      insert into public.dinner_notifications(recipient,kind,snapshot,dedupe_key)
        values(public.dinner_social_actor(who),'suggestions','{}',
          'suggestions:'||(now() at time zone 'UTC')::date) on conflict do nothing;
    end if;
  end loop;
  return new;
end $$;
create trigger dinner_notification_suggestion_created after insert on public.dinner_connection_suggestions
  for each row execute function public.dinner_notification_suggestion_created();

create function public.dinner_notifications_lazy(who text) returns void
language plpgsql set search_path='' as $$
declare p public.meal_plans; suggestion_row record; selected_at timestamptz;
begin
  who:=public.dinner_social_actor(who);
  for p in select plan_row.* from public.meal_plans plan_row join (
      -- Prefer the canonical account's OWN response if legacy aliases coexist.
      select distinct on(meal_id) meal_id,response from public.meal_plan_members
        where public.dinner_social_actor(account)=who
        order by meal_id,(account=who) desc,account
    ) own on own.meal_id=plan_row.id
    where public.dinner_social_actor(plan_row.owner)<>who and not public.dinner_pair_blocked(who,plan_row.owner)
      and coalesce(own.response->>'attendance','')<>'declined'
      and coalesce(plan_row.details->>'cancelled','false')<>'true'
      and nullif(plan_row.details->>'selectedTime','') is not null and nullif(plan_row.details->>'restaurant','') is not null
  loop
    begin selected_at:=(p.details->>'selectedTime')::timestamptz;
    exception when invalid_datetime_format or datetime_field_overflow then continue; end;
    if selected_at>now() and selected_at<=now()+interval '24 hours' then
      insert into public.dinner_notifications(recipient,kind,meal_id,snapshot,dedupe_key)
        values(who,'reminder',p.id,public.dinner_notification_snapshot(p.details,'reminder'),
          'reminder:'||p.id) on conflict do nothing;
    end if;
  end loop;
  for suggestion_row in select s.connection_id from public.dinner_connection_suggestions s
    join public.dinner_connections c on c.id=s.connection_id
    where who in(c.account_a,c.account_b) and c.state='pending' and s.expires_at>now()
      and s.expires_at<=now()+interval '7 days'
      and case when c.account_a=who then s.dismissed_a_at is null and c.acknowledged_a_at is null
        else s.dismissed_b_at is null and c.acknowledged_b_at is null end
      and not public.dinner_pair_blocked(c.account_a,c.account_b)
      and not exists(select 1 from public.dinner_suggestion_optouts where account in(c.account_a,c.account_b))
  loop
    insert into public.dinner_notifications(recipient,kind,snapshot,dedupe_key)
      values(who,'suggestions_expiring','{}','suggestions_expiring:'||suggestion_row.connection_id) on conflict do nothing;
  end loop;
end $$;

alter function public.meal_social_action(text,text,text,jsonb) rename to meal_social_before_notifications;
create function public.meal_social_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare n public.dinner_notifications; p public.meal_plans; items jsonb; offset_n integer; ids uuid[];
  unavailable constant jsonb:='{"error":"unavailable"}';
begin
  if operation not in ('notifications-list','notifications-count','notifications-read','notifications-read-all','notification-open') then
    if operation like 'notification%' then return unavailable; end if;
    return public.meal_social_before_notifications(actor,actor_name,operation,payload);
  end if;
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if actor is null or btrim(actor)='' or jsonb_typeof(payload) is distinct from 'object' then return unavailable; end if;
  if operation in ('notifications-list','notifications-count') then
    -- Existing app polling calls this path. No new cron or outside delivery.
    perform public.dinner_social_prune();
    perform public.meal_social_before_notifications(actor,actor_name,'suggestions-list','{}');
    perform public.dinner_notifications_lazy(actor);
  end if;
  if operation='notifications-list' then
    offset_n:=coalesce((payload->>'offset')::integer,0);
    if offset_n<0 then return unavailable; end if;
    select coalesce(jsonb_agg(jsonb_build_object('id',v.id,'kind',v.kind,'snapshot',v.snapshot,
      'createdAt',v.created_at,'readAt',v.read_at) order by v.created_at desc,v.id),'[]') into items
      from (select * from public.dinner_notifications where recipient=actor order by created_at desc,id limit 30 offset offset_n) v;
    return jsonb_build_object('items',items,'hasMore',exists(select 1 from public.dinner_notifications
      where recipient=actor order by created_at desc,id offset offset_n+30 limit 1),
      'unread',(select count(*) from public.dinner_notifications where recipient=actor and read_at is null));
  elsif operation='notifications-read' then
    if jsonb_typeof(payload->'ids') is distinct from 'array' or jsonb_array_length(payload->'ids')>30 then return unavailable; end if;
    select array_agg(v::uuid) into ids from jsonb_array_elements_text(payload->'ids') v;
    if exists(select 1 from unnest(ids) requested where not exists(select 1 from public.dinner_notifications
      where id=requested and recipient=actor)) then return unavailable; end if;
    update public.dinner_notifications set read_at=coalesce(read_at,now()) where recipient=actor and id=any(ids);
  elsif operation='notifications-read-all' then
    update public.dinner_notifications set read_at=coalesce(read_at,now()) where recipient=actor and read_at is null;
  elsif operation='notification-open' then
    select * into n from public.dinner_notifications where recipient=actor and id=(payload->>'id')::uuid;
    if not found then return unavailable; end if;
    if n.kind in ('suggestions','suggestions_expiring') then return '{"screen":"suggestions"}'; end if;
    select * into p from public.meal_plans where id=n.meal_id;
    if not found or public.dinner_pair_blocked(actor,p.owner) then return unavailable; end if;
    if public.dinner_social_actor(p.owner)=actor or exists(select 1 from public.meal_plan_members
      where meal_id=p.id and public.dinner_social_actor(account)=actor) then return jsonb_build_object('mealId',p.id); end if;
    if n.kind='invited' and public.dinner_social_open(p.details) and exists(select 1 from public.dinner_invitation_targets
      where meal_id=p.id and public.dinner_social_actor(target_account)=actor and state='invited'
        and (expires_at is null or expires_at>now())) then return jsonb_build_object('invite',p.invite); end if;
    return unavailable;
  end if;
  return jsonb_build_object('unread',(select count(*) from public.dinner_notifications where recipient=actor and read_at is null));
exception when invalid_text_representation or numeric_value_out_of_range then return unavailable;
end $$;

-- Receipts move with a verified link; identical keys merge without duplicating.
create function public.dinner_notifications_rekey() returns trigger
language plpgsql set search_path='' as $$
begin
  perform public.dinner_social_lock();
  insert into public.dinner_notifications as n(id,recipient,kind,meal_id,snapshot,created_at,read_at,dedupe_key)
    select gen_random_uuid(),new.google_sub,kind,meal_id,snapshot,created_at,read_at,dedupe_key
      from public.dinner_notifications where recipient='microsoft:'||new.microsoft_sub
    on conflict(recipient,dedupe_key) do update set read_at=coalesce(n.read_at,excluded.read_at);
  delete from public.dinner_notifications where recipient='microsoft:'||new.microsoft_sub;
  return new;
end $$;
create trigger dinner_notifications_rekey after insert on public.meal_microsoft_links
  for each row execute function public.dinner_notifications_rekey();

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace ns on ns.oid=p.pronamespace
    where ns.nspname='public' and (p.proname like 'dinner_notification%' or
      p.proname in ('meal_social_before_notifications','meal_social_action','dinner_social_prune','dinner_social_prune_before_notifications')) loop
    execute format('revoke all on function %s from public,anon,authenticated',f);
    execute format('grant execute on function %s to service_role',f);
  end loop;
end $$;
