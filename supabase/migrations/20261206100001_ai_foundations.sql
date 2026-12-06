-- Feature data is private to meal-planner's verified service-side actions.
create table public.ai_feature_flags (
  name text primary key, enabled boolean not null default false,
  allowed_accounts text[] not null default '{}'
);
insert into public.ai_feature_flags(name) values
  ('ai_signals'),('ai_recommend'),('ai_group_summary'),('ai_explanations');
create table public.ai_consent (
  account text primary key, status text not null check (status in ('granted','declined')),
  provider text not null, consent_version text not null, updated_at timestamptz not null default now()
);
create table public.ai_profile_settings (
  account text primary key, learning_enabled boolean not null default true, updated_at timestamptz not null default now()
);
create table public.taste_events (
  id uuid primary key default gen_random_uuid(), account text not null,
  kind text not null check (kind in ('vote','suggest','rsvp','list-save','list-remove','guide-heart','shown','dismissed','chosen')),
  place_name text check (length(place_name) between 1 and 450), place_id text check (length(place_id)<=255),
  meal_id uuid, created_at timestamptz not null default now()
);
create index taste_events_account_date on public.taste_events(account,created_at desc,id);
create table public.ai_usage_daily (day date primary key, cost_micros bigint not null check(cost_micros>=0));
create table public.ai_usage_monthly (month date primary key, cost_micros bigint not null check(cost_micros>=0));
create table public.ai_requests (
  id uuid primary key default gen_random_uuid(), account text not null, skill text not null,
  prompt_version text, schema_version text, model text,
  tokens_in integer not null default 0 check(tokens_in>=0), tokens_out integer not null default 0 check(tokens_out>=0),
  cost_micros bigint not null default 0 check(cost_micros>=0), latency_ms integer not null default 0 check(latency_ms>=0),
  status text not null check(status in ('reserved','success','fallback','cache_hit')), cache_hit boolean not null default false,
  fallback_reason text, created_at timestamptz not null default now(),
  -- Only actual provider attempts have a budget day. It stays fixed across midnight.
  budget_day date, daily_cap bigint, monthly_cap bigint
);
create index ai_requests_account_day on public.ai_requests(account,budget_day);
create table public.ai_explanation_cache (
  input_hash text primary key check (input_hash ~ '^[0-9a-f]{64}$'),
  payload jsonb not null, created_at timestamptz not null default now()
);
create index ai_cache_expiry on public.ai_explanation_cache(created_at);
create table public.ai_recommendations (
  id uuid primary key default gen_random_uuid(), account text not null, meal_id uuid not null,
  place_name text not null check(length(place_name) between 1 and 450), place_id text check(length(place_id)<=255),
  status text not null check(status in ('shown','chosen','dismissed')), updated_at timestamptz not null default now()
);
create unique index ai_recommendations_card on public.ai_recommendations
  (account,meal_id,lower(place_name),coalesce(place_id,''));

do $$
declare rel text;
begin
  foreach rel in array array['ai_feature_flags','ai_consent','ai_profile_settings','taste_events','ai_requests',
      'ai_usage_daily','ai_usage_monthly','ai_explanation_cache','ai_recommendations'] loop
    execute format('alter table public.%I enable row level security',rel);
    execute format('revoke all on public.%I from public,anon,authenticated',rel);
    execute format('grant select,insert,update,delete on public.%I to service_role',rel);
  end loop;
end $$;
-- Existing signals are erased by owner controls. Verified account linking is
-- the only operation that rekeys an existing signal, via its definer function.
revoke update on public.taste_events from service_role;

create function public.ai_flag(actor text,flag text) returns boolean
language sql stable security definer set search_path='' as $$
  select nullif(btrim(who),'') is not null and
    exists(select 1 from public.ai_feature_flags where name=flag and (enabled or who=any(allowed_accounts)))
    from public.dinner_social_actor(actor) who
$$;
create function public.ai_learning(actor text) returns boolean
language sql stable security definer set search_path='' as $$
  select public.ai_flag(actor,'ai_signals') and coalesce(
    (select learning_enabled from public.ai_profile_settings where account=public.dinner_social_actor(actor)),true)
$$;
-- Match the planner list's canonical owner/member admission predicate.
create function public.ai_meal_visible(actor text,meal uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select nullif(btrim(actor),'') is not null and exists(select 1 from public.meal_plans p
    where p.id=meal and (p.owner=actor or exists(select 1 from public.meal_plan_members m where m.meal_id=meal and m.account=actor)))
$$;
create function public.ai_can_explain(actor text,capability text) returns boolean
language sql stable security definer set search_path='' as $$
  select public.ai_flag(actor,'ai_explanations') and
    case when capability is null then public.ai_flag(actor,'ai_recommend') or public.ai_flag(actor,'ai_group_summary')
      else capability in ('ai_recommend','ai_group_summary') and public.ai_flag(actor,capability) end and
    exists(select 1 from public.ai_consent where account=public.dinner_social_actor(actor)
      and status='granted' and provider='openai' and consent_version='1')
$$;
create function public.ai_state(actor text) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'flags',(select jsonb_object_agg(name,public.ai_flag(actor,name)) from public.ai_feature_flags),
    'consent',(select status from public.ai_consent where account=who and provider='openai' and consent_version='1'),
    'learningEnabled',coalesce((select learning_enabled from public.ai_profile_settings where account=who),true))
    from public.dinner_social_actor(actor) who
$$;

create function public.ai_profile(actor text,operation text,payload jsonb,session_digest text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare unavailable constant jsonb:='{"error":"unavailable"}';
begin
  if operation<>'ai-profile-get' then perform public.dinner_social_lock(); end if;
  actor:=public.dinner_social_actor(actor);
  -- meal-planner supplies this digest from the verified credential. A
  -- remembered sign-in revoked by erasure or sign-out cannot revive a choice.
  if operation<>'ai-profile-get' and session_digest is not null and not exists(
    select 1 from public.meal_remembered_sessions s where s.token_hash=session_digest and s.expires_at>clock_timestamp()
      and public.dinner_social_actor(case when s.microsoft then 'microsoft:'||s.account else s.account end)=actor for update
  ) then return unavailable; end if;
  if jsonb_typeof(payload) is distinct from 'object' or
    exists(select 1 from jsonb_each_text(payload) f where f.key in
      ('actor','owner','account','ownerAccount','targetAccount','accountId') and f.value is distinct from actor)
    then return unavailable; end if;
  if operation='ai-consent-set' then
    if not (public.ai_flag(actor,'ai_recommend') or public.ai_flag(actor,'ai_group_summary') or public.ai_flag(actor,'ai_explanations'))
      or (payload->>'status') is null or payload->>'status' not in ('granted','declined') then return unavailable; end if;
    insert into public.ai_consent(account,status,provider,consent_version) values(actor,payload->>'status','openai','1')
      on conflict(account) do update set status=excluded.status,provider=excluded.provider,
        consent_version=excluded.consent_version,updated_at=now();
    return '{"ok":true}';
  end if;
  if not public.ai_flag(actor,'ai_signals') then return unavailable; end if;
  if operation='ai-profile-get' then
    return jsonb_build_object('learningEnabled',public.ai_learning(actor),'items',coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',id,'name',place_name,'placeId',place_id,
        'mealId',meal_id,'kind',kind,'createdAt',created_at)) order by created_at desc,id)
      from public.taste_events where account=actor),'[]'::jsonb));
  elsif operation='ai-profile-set' and jsonb_typeof(payload->'learningEnabled')='boolean' then
    insert into public.ai_profile_settings(account,learning_enabled) values(actor,(payload->>'learningEnabled')::boolean)
      on conflict(account) do update set learning_enabled=excluded.learning_enabled,updated_at=now();
  elsif operation='ai-profile-remove' then
    delete from public.taste_events where account=actor and id=(payload->>'id')::uuid;
    if not found then return unavailable; end if;
  elsif operation='ai-profile-clear' then
    delete from public.taste_events where account=actor;
  else return unavailable;
  end if;
  return '{"ok":true}';
exception when invalid_text_representation then return unavailable;
end $$;

create function public.ai_budget_reserve(actor text,meal uuid,request_id uuid,skill text,estimated bigint,daily_cap bigint,monthly_cap bigint)
returns boolean language plpgsql security definer set search_path='' as $$
declare today date:=(now() at time zone 'UTC')::date; month_start date:=date_trunc('month',today)::date; reserved boolean;
begin
  if request_id is null or estimated is null or daily_cap is null or monthly_cap is null or
    least(estimated,daily_cap,monthly_cap)<0 or estimated>least(daily_cap,monthly_cap) or
    skill is null or skill not in ('ai-recommend','ai-group-summary') then return false; end if;
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if not public.ai_meal_visible(actor,meal) then return false; end if;
  -- The common month row serializes all workers before the statement that reads
  -- both balances and the account's request count. Finish uses the same order.
  insert into public.ai_usage_monthly(month,cost_micros) values(month_start,0) on conflict do nothing;
  perform 1 from public.ai_usage_monthly where month=month_start for update;
  with attempt as (
    insert into public.ai_requests(id,account,skill,status,budget_day,daily_cap,monthly_cap,cost_micros)
      select request_id,actor,skill,'reserved',today,daily_cap,monthly_cap,estimated where
        public.ai_can_explain(actor,replace(skill,'-','_'))
        and coalesce((select cost_micros from public.ai_usage_daily where day=today),0)<=daily_cap-estimated
        and (select cost_micros from public.ai_usage_monthly where month=month_start)<=monthly_cap-estimated
        and (select count(*) from public.ai_requests where account=actor and budget_day=today)<30
      on conflict(id) do nothing returning cost_micros
  ), charge_day as (
    insert into public.ai_usage_daily as d(day,cost_micros) select today,cost_micros from attempt
      on conflict(day) do update set cost_micros=d.cost_micros+excluded.cost_micros
  ), charge_month as (
    update public.ai_usage_monthly m set cost_micros=m.cost_micros+a.cost_micros from attempt a where m.month=month_start
  ) select exists(select 1 from attempt) into reserved;
  return reserved;
end $$;

create function public.ai_budget_finish(actor text,request_id uuid,actual bigint,metadata jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
declare r public.ai_requests; month_start date; month_used bigint; day_used bigint; delta bigint;
begin
  actor:=public.dinner_social_actor(actor);
  if actual is null or actual<0 or coalesce(metadata->>'status','') not in ('success','fallback') then return false; end if;
  select * into r from public.ai_requests where account=actor and id=request_id and budget_day is not null;
  if not found then return false; end if;
  month_start:=date_trunc('month',r.budget_day)::date;
  select cost_micros into month_used from public.ai_usage_monthly where month=month_start for update;
  select * into r from public.ai_requests where account=actor and id=request_id for update;
  if not found or r.status<>'reserved' then return false; end if;
  select cost_micros into day_used from public.ai_usage_daily where day=r.budget_day for update;
  delta:=least(actual-r.cost_micros,greatest(r.daily_cap-day_used,0),greatest(r.monthly_cap-month_used,0));
  update public.ai_usage_daily set cost_micros=cost_micros+delta where day=r.budget_day;
  update public.ai_usage_monthly set cost_micros=cost_micros+delta where month=month_start;
  update public.ai_requests set cost_micros=r.cost_micros+delta,status=metadata->>'status',
    prompt_version=left(metadata->>'promptVersion',80),schema_version=left(metadata->>'schemaVersion',80),
    model=left(metadata->>'model',100),tokens_in=coalesce((metadata->>'tokensIn')::integer,0),
    tokens_out=coalesce((metadata->>'tokensOut')::integer,0),latency_ms=coalesce((metadata->>'latencyMs')::integer,0),
    fallback_reason=left(metadata->>'fallbackReason',64) where id=request_id;
  return true;
end $$;

create function public.ai_log(actor text,meal uuid,metadata jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if not public.ai_meal_visible(actor,meal) or coalesce(metadata->>'skill','') not in ('ai-recommend','ai-group-summary')
    or not public.ai_flag(actor,replace(metadata->>'skill','-','_'))
    or coalesce(metadata->>'status','') not in ('fallback','cache_hit') then return false; end if;
  insert into public.ai_requests(account,skill,prompt_version,schema_version,model,status,cache_hit,fallback_reason,latency_ms)
    values(actor,metadata->>'skill',left(metadata->>'promptVersion',80),left(metadata->>'schemaVersion',80),
      left(metadata->>'model',100),metadata->>'status',metadata->>'status'='cache_hit',left(metadata->>'fallbackReason',64),
      coalesce((metadata->>'latencyMs')::integer,0));
  return true;
end $$;

create function public.ai_cache_get(actor text,input_hash text) returns jsonb
language sql stable security definer set search_path='' as $$
  select c.payload from public.ai_explanation_cache c where public.ai_can_explain(actor,null)
    and c.input_hash=$2 and c.created_at>now()-interval '7 days'
$$;
create function public.ai_cache_put(actor text,input_hash text,payload jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform public.dinner_social_lock();
  if not public.ai_can_explain(actor,null) then return; end if;
  delete from public.ai_explanation_cache where created_at<=now()-interval '7 days';
  insert into public.ai_explanation_cache values($2,$3,now())
    on conflict on constraint ai_explanation_cache_pkey do update set payload=excluded.payload,created_at=excluded.created_at;
end $$;

revoke all on function public.ai_flag(text,text),public.ai_learning(text),public.ai_meal_visible(text,uuid),public.ai_state(text),
  public.ai_profile(text,text,jsonb,text),public.ai_budget_reserve(text,uuid,uuid,text,bigint,bigint,bigint),public.ai_budget_finish(text,uuid,bigint,jsonb),
  public.ai_log(text,uuid,jsonb),public.ai_can_explain(text,text),public.ai_cache_get(text,text),public.ai_cache_put(text,text,jsonb) from public,anon,authenticated;
grant execute on function public.ai_flag(text,text),public.ai_learning(text),public.ai_meal_visible(text,uuid),public.ai_state(text),
  public.ai_profile(text,text,jsonb,text),public.ai_budget_reserve(text,uuid,uuid,text,bigint,bigint,bigint),public.ai_budget_finish(text,uuid,bigint,jsonb),
  public.ai_log(text,uuid,jsonb),public.ai_can_explain(text,text),public.ai_cache_get(text,text),public.ai_cache_put(text,text,jsonb) to service_role;
