-- Delete an authenticated Enkai meal-planner account using the existing schema.
-- dinner_social_actor excludes anonymous dinner owners and voters from connection suggestions.
-- meal_planner_action lets guests join without creating a connection to a removed host.
-- meal_planner_before_social exposes hostRemoved and omits anonymous voters from named attendance.
-- dinner_notification_members excludes anonymous ballots from notification recipients.

create or replace function public.dinner_social_actor(who text) returns text
language sql stable set search_path='' as $$
  select case when who like 'deleted:%' then '' else coalesce((select google_sub from public.meal_microsoft_links where 'microsoft:'||microsoft_sub=who),who) end
$$;

create or replace function public.meal_planner_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; p public.meal_plans; c public.dinner_connections; host text;
begin
  if operation='join' then
    perform public.dinner_social_lock();
    actor:=public.dinner_social_actor(actor);
  end if;
  -- Let the prior layer handle admission, membership, targets and join throttling;
  -- own its social write here so a legacy host alias cannot create a second pair.
  result:=public.meal_planner_before_suggestions(actor,actor_name,operation,case when operation='join' then payload-'connect' else payload end);
  if operation='join' and payload->'connect'='1'::jsonb and not(result ? 'error') then
    select * into p from public.meal_plans where id=(result->>'id')::uuid;
    host:=public.dinner_social_actor(p.owner);
    if host<>'' and actor<>host and public.dinner_social_open(p.details) and not public.dinner_pair_blocked(actor,host) then
      select * into c from public.dinner_connections where account_a=least(actor,host) and account_b=greatest(actor,host);
      if not found then
        if not exists(select 1 from public.dinner_social_limits where account in(actor,host) and kind='connection'
          and bucket=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC' and used>=20) then
          perform public.dinner_social_quota(actor,'connection',1,20);
          perform public.dinner_social_quota(host,'connection',1,20);
          insert into public.dinner_connections(account_a,account_b,name_a,name_b,state,acknowledged_a_at,acknowledged_b_at)
            values(least(actor,host),greatest(actor,host),
              case when actor<host then left(actor_name,100) else coalesce(p.details->>'hostName','Your host') end,
              case when actor<host then coalesce(p.details->>'hostName','Your host') else left(actor_name,100) end,
              'active',now(),now()) returning * into c;
        end if;
      elsif c.state='pending' then
        if public.dinner_suggestion_activate(c.id,true) then c.state:='active'; end if;
      end if;
      if c.state='active' then
        update public.dinner_connections set name_a=case when account_a=actor then left(actor_name,100) else name_a end,
          name_b=case when account_b=actor then left(actor_name,100) else name_b end,updated_at=now() where id=c.id;
        insert into public.dinner_connection_events(connection_id,source_meal,kind) values(c.id,p.id,'join') on conflict do nothing;
        result:=result||'{"connected":true}'::jsonb;
      end if;
    end if;
  end if;
  return result;
end $$;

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
        'attendanceResponses',coalesce((select jsonb_agg(jsonb_build_object('name',v.display_name,'attendance','going')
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
      ) || case when plan_row.owner=actor and not public.meal_scheduling_ended(plan_row.details)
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

create or replace function public.dinner_notification_members(meal uuid, who text, k text, d jsonb, event_key text) returns void
language sql set search_path='' as $$
  insert into public.dinner_notifications(recipient,kind,meal_id,snapshot,dedupe_key)
    select distinct public.dinner_social_actor(m.account),k,meal,public.dinner_notification_snapshot(d,k),event_key
    from public.meal_plan_members m join public.meal_plans p on p.id=m.meal_id
    where m.meal_id=meal and m.account not like 'deleted:%' and public.dinner_social_actor(m.account)<>public.dinner_social_actor(who)
      and public.dinner_social_actor(m.account)<>public.dinner_social_actor(p.owner)
      and not public.dinner_pair_blocked(m.account,p.owner)
      and not public.dinner_pair_blocked(m.account,who)
    on conflict(recipient,dedupe_key) do nothing
$$;

create function public.meal_delete_account(actor text,microsoft boolean,session_digest text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare google_id text; ms_id text; accounts text[]; hosted uuid[]; emails text[];
begin
  if nullif(btrim(actor),'') is null or actor like 'deleted:%' or microsoft is null or length(actor)>255 then return '{"error":"unavailable"}'; end if;
  -- Link, join, social mutations and deletion acquire this lock before meal locks.
  perform public.dinner_social_lock();
  if session_digest is not null and not exists(select 1 from public.meal_remembered_sessions s
    where s.token_hash=session_digest and s.account=actor and s.microsoft=meal_delete_account.microsoft
      and s.expires_at>clock_timestamp() for update) then return '{"error":"unavailable"}'; end if;
  if microsoft then
    ms_id:=actor;
    select google_sub into google_id from public.meal_microsoft_links where microsoft_sub=ms_id;
  else
    google_id:=actor;
    select microsoft_sub into ms_id from public.meal_microsoft_links where google_sub=google_id;
  end if;
  accounts:=array_remove(array[google_id,'microsoft:'||ms_id],null);
  perform p.id from public.meal_plans p where p.owner=any(accounts) or exists
    (select 1 from public.meal_plan_members m where m.meal_id=p.id and m.account=any(accounts)) order by p.id for update;
  select coalesce(array_agg(id),'{}') into hosted from public.meal_plans where owner=any(accounts);

  select coalesce(array_agg(lower(email)), '{}') into emails from (
    select email from public.meal_calendar_profiles where account=any(accounts) and email is not null
    union select email from public.meal_calendar_connections where account=any(accounts)
  ) addresses;

  -- Retain the shared dinner and its options, but clear the host's private roster
  -- and any older unprojected fields containing identifying information.
  update public.meal_plans p set owner='deleted:'||gen_random_uuid(),
    details=coalesce((select jsonb_object_agg(key,value) from jsonb_each(p.details) where key in
      ('title','location','duration','timeZone','times','restaurants','selectedTime','restaurant','status','cancelled')),'{}')
      ||jsonb_build_object('venues',coalesce((select jsonb_agg(jsonb_build_object(
        'name',v->>'name','placeId',v->>'placeId') order by n)
        from jsonb_array_elements(case when jsonb_typeof(p.details->'venues')='array' then p.details->'venues' else '[]'::jsonb end)
          with ordinality items(v,n) where jsonb_typeof(v->'name')='string' and jsonb_typeof(v->'placeId')='string'), '[]'))
      ||'{"hostRemoved":true,"hostName":"Your host","calendarEnabled":false,"guests":[],"attending":[]}'::jsonb,
    version=version+1 where id=any(hosted);

  -- Match manual names against memberships on this dinner only. If a remaining
  -- member shares the name, the other host's roster still describes that guest.
  with cleaned_fields as (
    select p.id, field.key, field.value as original,
      coalesce((select jsonb_agg(v order by n)
        from jsonb_array_elements(field.value) with ordinality entries(v,n)
        where not case when field.key in ('guests','attending') then
            jsonb_typeof(v)='string' and (btrim(v#>>'{}')=any(accounts) or lower(btrim(v#>>'{}'))=any(emails)
              or (select bool_and(m.account=any(accounts)) from public.meal_plan_members m
                where m.meal_id=p.id and lower(btrim(m.display_name))=lower(btrim(v#>>'{}'))) is true)
          else coalesce(v->>'account'=any(accounts),false) or coalesce(v->>'memberRef'=any(accounts),false) end
      ),'[]'::jsonb) as cleaned
    from public.meal_plans p cross join lateral jsonb_each(p.details) field
    where p.id<>all(hosted) and exists(select 1 from public.meal_plan_members m where m.meal_id=p.id and m.account=any(accounts))
      and field.key in ('guests','attending','responses','legacyResponses') and jsonb_typeof(field.value)='array'
  ), changes as (
    select id,jsonb_object_agg(key,cleaned) as fields from cleaned_fields where original<>cleaned group by id
  ) update public.meal_plans p set details=p.details||c.fields,version=p.version+1 from changes c where c.id=p.id;

  -- Select one ballot per dinner before erasing the membership. Older linked
  -- aliases can coexist; the existing planner prefers the canonical response.
  -- Only actual dinner options/RSVP values survive, never free-form legacy JSON.
  with removed as (
    delete from public.meal_plan_members where account=any(accounts) returning *
  ), ballots as (
    select distinct on (meal_id) meal_id,response from removed
      where not(meal_id=any(hosted)) and jsonb_typeof(response)='object'
      order by meal_id,(account=google_id) desc nulls last,account
  ) insert into public.meal_plan_members(meal_id,account,display_name,response)
    select b.meal_id,'deleted:'||gen_random_uuid(),'',
      coalesce((select jsonb_object_agg(field,coalesce((select jsonb_agg(v order by n)
        from jsonb_array_elements(case when jsonb_typeof(b.response->field)='array' then b.response->field else '[]'::jsonb end)
          with ordinality vals(v,n) where jsonb_typeof(v)='string' and p.details->field @> jsonb_build_array(v)),'[]'::jsonb))
        from unnest(array['times','restaurants']) f(field) where b.response ? field),'{}'::jsonb)
      || case when b.response->>'attendance' in ('going','maybe','declined')
          then jsonb_build_object('attendance',b.response->>'attendance') else '{}'::jsonb end
      from ballots b join public.meal_plans p on p.id=b.meal_id;

  delete from public.meal_calendar_oauth_states where account=any(accounts);
  delete from public.meal_calendar_connections where account=any(accounts);
  delete from public.meal_calendar_profiles where account=any(accounts);
  delete from public.meal_calendar_events where account=any(accounts) or meal_id=any(hosted);
  delete from public.meal_calendar_replies where account=any(accounts) or meal_id=any(hosted);
  delete from public.meal_calendar_jobs where meal_id=any(hosted);
  delete from public.meal_agent_preferences where owner=any(accounts) or meal_id=any(hosted);
  delete from public.meal_agent_tries where meal_id=any(hosted);
  delete from public.meal_agent_results where meal_id=any(hosted);
  delete from public.meal_remembered_sessions s where
    (not s.microsoft and s.account=google_id) or (s.microsoft and s.account=ms_id);
  delete from public.meal_restaurant_suggestions where account=any(accounts);
  delete from public.meal_diet_profiles where account=any(accounts);
  delete from public.meal_place_list_imports where owner_account=any(accounts);
  delete from public.meal_place_lists where owner_account=any(accounts); -- cascades items
  delete from public.saved_groups where owner_account=any(accounts); -- cascades memberships, exclusions, shares
  with removed as (
    delete from public.saved_group_members where member_account=any(accounts) returning saved_group_id
  ) update public.saved_groups set version=version+1,updated_at=now() where id in(select saved_group_id from removed);
  delete from public.saved_group_exclusions where owner_account=any(accounts) or member_account=any(accounts);
  delete from public.saved_group_shares where viewer_account=any(accounts);
  delete from public.dinner_invitation_targets where host_account=any(accounts) or target_account=any(accounts);
  delete from public.dinner_abuse_reports where reporter_account=any(accounts) or subject_account=any(accounts);
  delete from public.dinner_connections where account_a=any(accounts) or account_b=any(accounts); -- cascades events and suggestions
  delete from public.dinner_blocks where blocker_account=any(accounts) or blocked_account=any(accounts);
  delete from public.dinner_social_limits where account=any(accounts);
  delete from public.dinner_suggestion_optouts where account=any(accounts);
  delete from public.dinner_notifications where recipient=any(accounts);
  update public.dinner_notifications set snapshot=snapshot-'hostFirstName'
    where meal_id=any(hosted) and snapshot ? 'hostFirstName';
  delete from public.meal_microsoft_links where google_sub=google_id and microsoft_sub=ms_id;
  return '{"ok":true}';
end $$;

revoke all on function public.meal_delete_account(text,boolean,text) from public,anon,authenticated;
grant execute on function public.meal_delete_account(text,boolean,text) to service_role;
