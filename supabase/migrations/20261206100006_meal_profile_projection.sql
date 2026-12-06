-- Handles belong to the viewing account. Never project a provider subject or infer
-- the owner of a name typed by a host. The profile fetch checks the relationship again.
create function public.meal_profile_handle(viewer text, subject text) returns text
language sql stable set search_path='' as $$
  with pair as (select public.dinner_social_actor(viewer) a, public.dinner_social_actor(subject) b)
  select case when a='' or b='' then null when a=b then 'self' else (
    select c.id::text from public.dinner_connections c
    where c.account_a=least(a,b) and c.account_b=greatest(a,b) and c.state='active'
      and not public.dinner_pair_blocked(a,b)) end from pair
$$;

-- The preview stays public and carries no handle. A signed-in visitor can resolve
-- a host from the invitation code only when already entitled to see their photo.
create function public.meal_profile_invite_handles(actor text, invites uuid[]) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_object_agg(i.invite,i.handle),'{}'::jsonb) from (
    select p.invite, public.meal_profile_handle(actor,p.owner) as handle from public.meal_plans p
    where cardinality(invites)<=50 and p.invite=any(invites) and p.details->>'hostRemoved' is distinct from 'true'
  ) i where i.handle is not null
$$;
revoke all on function public.meal_profile_handle(text,text),public.meal_profile_invite_handles(text,uuid[]) from public,anon,authenticated;
grant execute on function public.meal_profile_handle(text,text),public.meal_profile_invite_handles(text,uuid[]) to service_role;

-- The original diet projection lives beneath the later Find a time wrapper.
-- Extend just its per-member SELECT, retaining its consent and expiry checks.
do $migration$
declare
  definition text:=pg_get_functiondef('public.meal_social_before_find_time(text,text,text,jsonb)'::regprocedure);
  previous text:=$old$jsonb_build_object('name',m.name,'tags',d.tags,'note',d.note)$old$;
  projection text:=$new$jsonb_strip_nulls(jsonb_build_object('name',m.name,'tags',d.tags,'note',d.note,
    'profileHandle',public.meal_profile_handle(actor,m.account)))$new$;
begin
  if strpos(definition,previous)=0 then raise exception 'Expected host diet projection is missing'; end if;
  execute replace(definition,previous,projection);
end $migration$;

-- Extend the existing list projection in place so each handle is bound to the
-- same membership row and RSVP snapshot as its label, including duplicate names.
create or replace function public.meal_planner_before_social(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare result jsonb; p public.meal_plans; schedule jsonb;
begin
  if operation='list' then
    -- Build the public read model directly. Never merge arbitrary details or
    -- the legacy wrappers' named responses into a browser result.
    -- Microsoft list calls delegate here after resolving the linked identity.
    return coalesce((select jsonb_agg(
      coalesce((select jsonb_object_agg(key,value) from jsonb_each(plan_row.details)
        where key in ('title','location','duration','timeZone','times','restaurants',
          'selectedTime','restaurant','status','hostName','calendarEnabled','cancelled','hostRemoved')), '{}'::jsonb)
      || jsonb_build_object(
        'id',plan_row.id,'version',plan_row.version,'organizer',plan_row.owner=actor,
        'invite',case when plan_row.owner=actor then plan_row.invite end,
        'guests',case when plan_row.owner=actor then coalesce(plan_row.details->'guests','[]'::jsonb) else '[]'::jsonb end,
        'attending',case when plan_row.owner=actor then coalesce(plan_row.details->'attending','[]'::jsonb) else '[]'::jsonb end,
        'venues',coalesce((select jsonb_agg(jsonb_build_object('name',v->>'name','placeId',v->>'placeId'))
          from jsonb_array_elements(coalesce(plan_row.details->'venues','[]'::jsonb)) v),'[]'::jsonb),
        'myVote',case when public.meal_scheduling_ended(plan_row.details) then m.response-'times' else m.response end,
        -- Cached old clients read responses.length and joinedCount. Keep these
        -- compatibility fields empty/zero for every caller; never disclose peers.
        'responses','[]'::jsonb,'joinedCount',0,
        'hasOtherResponses',plan_row.owner=actor and exists(select 1 from public.meal_plan_members v
          where v.meal_id=plan_row.id and v.account<>actor and v.account<>plan_row.owner and v.response is not null),
        'restaurantTallies',case when plan_row.owner=actor and coalesce(plan_row.details->>'restaurant','')='' and coalesce(plan_row.details->>'cancelled','false')<>'true'
          then coalesce((select jsonb_agg(jsonb_build_object('value',option,'count',(
            select count(*) from public.meal_plan_members v where v.meal_id=plan_row.id
              and v.response->'restaurants' @> jsonb_build_array(option))) order by n)
            from jsonb_array_elements_text(plan_row.details->'restaurants') with ordinality options(option,n)), '[]'::jsonb)
          else '[]'::jsonb end,
        -- An explicit going RSVP consents to affirmative attendance disclosure.
        -- Never publish tentative/negative replies or reconfirmation history.
        'attendanceResponses',coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'name',v.display_name,'attendance','going','profileHandle',public.meal_profile_handle(actor,v.account)))
          order by v.display_name,v.account) from public.meal_plan_members v
          where v.meal_id=plan_row.id and v.account<>plan_row.owner and v.account not like 'deleted:%' and v.response->>'attendance'='going'
            and coalesce((v.response->>'needsReconfirmation')::boolean,false)=false
            and coalesce(plan_row.details->>'selectedTime','')<>'' and coalesce(plan_row.details->>'restaurant','')<>''),'[]'::jsonb),
        'suggested',exists(select 1 from public.meal_restaurant_suggestions s where s.meal_id=plan_row.id
          and (s.account=actor or s.account in (select 'microsoft:'||l.microsoft_sub
            from public.meal_microsoft_links l where l.google_sub=actor))),
        'calendarSync',coalesce((select jsonb_build_object('status',e.status,'updatedAt',e.updated_at)
          from public.meal_calendar_events e where e.meal_id=plan_row.id),'{}'::jsonb),
        'myCalendar',coalesce((select jsonb_build_object('status',r.status,'updatedAt',r.updated_at)
          from public.meal_calendar_replies r where r.meal_id=plan_row.id and r.account=actor),'{}'::jsonb)
      ) || jsonb_strip_nulls(jsonb_build_object('hostProfile',
        public.meal_profile_handle(actor,plan_row.owner))) || case when plan_row.owner=actor and not public.meal_scheduling_ended(plan_row.details)
        then coalesce((select jsonb_build_object('agentResult',jsonb_build_object(
          'status',ar.status,'computedAt',ar.computed_at,'optionsVersion',ar.options_hash)
          ||case when ar.status='works' then jsonb_build_object('proposedTime',to_char(ar.proposed_time at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) else '{}'::jsonb end)
          -- Every input_rev bump atomically clears status, so a nonnull status
          -- is bound to the current revision; the ordered-plan hash is checked too.
          from public.meal_agent_results ar where ar.meal_id=plan_row.id and ar.status is not null
            and ar.options_hash=public.meal_agent_options_hash(plan_row.details)), '{}'::jsonb)
        else '{}'::jsonb end order by plan_row.created_at desc)
      from public.meal_plans plan_row left join public.meal_plan_members m on m.meal_id=plan_row.id and m.account=actor
      where plan_row.owner=actor or m.account is not null),'[]'::jsonb);
  end if;
  -- Keep plan and confirmation updates in the same transaction and row lock.
  if operation in ('respond','rsvp','manage','vote','suggest') then
    select * into p from public.meal_plans where id=(payload->>'id')::uuid for update;
    if p.details->>'cancelled'='true' then return jsonb_build_object('error','This dinner was cancelled.'); end if;
  end if;
  if operation in ('respond','rsvp') and (coalesce(p.details->>'selectedTime','')='' or coalesce(p.details->>'restaurant','')='') then
    if operation='rsvp' then return jsonb_build_object('error','Save availability now; RSVP when the date and restaurant are final.'); end if;
    payload:=(payload-'attendance')||jsonb_build_object('calendarAccept',false);
  end if;
  result:=public.meal_planner_before_calendar(actor,actor_name,operation,payload);
  if result ? 'error' then return result; end if;
  if operation in ('respond','rsvp') then
    schedule:=jsonb_build_array(p.details->>'selectedTime',p.details->'duration',p.details->>'timeZone');
    update public.meal_plan_members set response=response || jsonb_build_object(
      'confirmedSchedule',case when coalesce(p.details->>'selectedTime','')<>'' then schedule else null end,
      'calendarAccept',coalesce((payload->>'calendarAccept')::boolean,false)
    ) where meal_id=p.id and account=actor;
  end if;
  if operation='manage' and (p.details->>'restaurant' is distinct from payload->'details'->>'restaurant' or jsonb_build_array(p.details->>'selectedTime',p.details->'duration',p.details->>'timeZone')
    is distinct from jsonb_build_array(payload->'details'->>'selectedTime',payload->'details'->'duration',payload->'details'->>'timeZone')) then
    update public.meal_plan_members set response=(response-'confirmedSchedule'-'calendarAccept') ||
      jsonb_build_object('attendance',case when response->>'attendance'='declined' then 'declined' else 'maybe' end,
      'needsReconfirmation',true) where meal_id=p.id and response is not null;
    update public.meal_calendar_replies set status='needs_confirmation',desired_hash=null where meal_id=p.id;
  elsif operation in ('respond','rsvp') then
    update public.meal_plan_members set response=response-'needsReconfirmation' where meal_id=p.id and account=actor;
    update public.meal_calendar_replies set desired_hash=null,status='pending' where meal_id=p.id and account=actor;
  end if;
  if operation in ('create','manage','join','respond','rsvp') then
    perform public.meal_calendar_enqueue((result->>'id')::uuid);
  end if;
  if operation='manage' then perform public.purge_meal_scheduling_data(now(),p.id); end if;
  return result;
end $$;
