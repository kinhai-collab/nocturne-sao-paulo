-- An account-level draft uses the same tester switches, OpenAI permission,
-- per-account attempt count and shared balances as dinner explanations.
create function public.ai_bio_enabled(actor text) returns boolean
language sql stable security definer set search_path='' as $$
  select public.ai_learning(actor) and public.ai_can_explain(actor,'ai_recommend')
$$;

-- food_terms is a fixed dictionary supplied by the edge, never the client.
-- Return only matching dictionary entries. Dismissals/removals supersede an
-- older positive for the same place. An impression or RSVP alone is ambiguous.
create function public.ai_bio_tastes(actor text,food_terms text[]) returns text[]
language sql stable security definer set search_path='' as $$
  select case when public.ai_bio_enabled(actor) and cardinality(food_terms) between 1 and 64 then array(
    with recent as (
      select id,lower(btrim(place_name)) as place,kind,created_at from public.taste_events
      where account=public.dinner_social_actor(actor) and place_name is not null
        and kind in ('list-save','guide-heart','chosen','vote','suggest','list-remove','dismissed')
      order by created_at desc,id desc limit 250
    ), latest as (
      select distinct on (place) place,kind from recent order by place,created_at desc,id desc
    )
    select term from latest cross join lateral regexp_split_to_table(place,'[^a-z]+') as words(term)
    where kind not in ('list-remove','dismissed') and term=any(food_terms)
    group by term order by count(distinct place) desc,term limit 8
  ) else '{}'::text[] end
$$;

create or replace function public.ai_budget_reserve(actor text,meal uuid,request_id uuid,skill text,estimated bigint,daily_cap bigint,monthly_cap bigint)
returns boolean language plpgsql security definer set search_path='' as $$
declare today date:=(now() at time zone 'UTC')::date; month_start date:=date_trunc('month',today)::date; reserved boolean;
begin
  if request_id is null or estimated is null or daily_cap is null or monthly_cap is null or
    least(estimated,daily_cap,monthly_cap)<0 or estimated>least(daily_cap,monthly_cap) or
    skill is null or skill not in ('ai-recommend','ai-group-summary','ai-bio-draft') then return false; end if;
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if skill='ai-bio-draft' then
    if meal is not null then return false; end if;
  elsif not public.ai_meal_visible(actor,meal) then
    return false;
  end if;
  insert into public.ai_usage_monthly(month,cost_micros) values(month_start,0) on conflict do nothing;
  perform 1 from public.ai_usage_monthly where month=month_start for update;
  with attempt as (
    insert into public.ai_requests(id,account,skill,status,budget_day,daily_cap,monthly_cap,cost_micros)
      select request_id,actor,skill,'reserved',today,daily_cap,monthly_cap,estimated where
        case when skill='ai-bio-draft' then public.ai_bio_enabled(actor)
          else public.ai_can_explain(actor,replace(skill,'-','_')) end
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

-- Reconcile paid work even if permission changed during the provider call.
-- The edge releases a bio only when this final in-transaction check succeeds.
alter function public.ai_budget_finish(text,uuid,bigint,jsonb) rename to ai_finalize_charge;
create function public.ai_budget_finish(actor text,request_id uuid,actual bigint,metadata jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
declare eligible boolean:=true; charged boolean;
begin
  if exists(select 1 from public.ai_requests r where r.id=request_id and r.skill='ai-bio-draft') then
    perform public.dinner_social_lock();
    eligible:=public.ai_bio_enabled(actor);
    if not eligible then
      metadata:=metadata||'{"status":"fallback","fallbackReason":"eligibility_changed"}'::jsonb;
    end if;
  end if;
  charged:=public.ai_finalize_charge(actor,request_id,actual,metadata);
  return charged and eligible;
end $$;

create or replace function public.ai_log(actor text,meal uuid,metadata jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if metadata->>'skill'='ai-bio-draft' then
    if meal is not null or not public.ai_bio_enabled(actor) or metadata->>'status' is distinct from 'fallback' then return false; end if;
  elsif not public.ai_meal_visible(actor,meal) or coalesce(metadata->>'skill','') not in ('ai-recommend','ai-group-summary')
    or not public.ai_flag(actor,replace(metadata->>'skill','-','_'))
    or coalesce(metadata->>'status','') not in ('fallback','cache_hit') then return false; end if;
  insert into public.ai_requests(account,skill,prompt_version,schema_version,model,status,cache_hit,fallback_reason,latency_ms)
    values(actor,metadata->>'skill',left(metadata->>'promptVersion',80),left(metadata->>'schemaVersion',80),
      left(metadata->>'model',100),metadata->>'status',metadata->>'status'='cache_hit',left(metadata->>'fallbackReason',64),
      coalesce((metadata->>'latencyMs')::integer,0));
  return true;
end $$;

revoke all on function public.ai_bio_enabled(text),public.ai_bio_tastes(text,text[]),public.ai_budget_finish(text,uuid,bigint,jsonb)
  from public,anon,authenticated;
grant execute on function public.ai_bio_enabled(text),public.ai_bio_tastes(text,text[]),public.ai_budget_finish(text,uuid,bigint,jsonb)
  to service_role;
