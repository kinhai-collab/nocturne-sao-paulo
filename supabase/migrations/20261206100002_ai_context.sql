-- Use the same read-only planner projection as the signed-in dinner screen for
-- admission, option order, tallies and matcher visibility. None of its other
-- fields (including the roster, ballots and synchronization metadata) is returned.
create function public.ai_context(actor text,meal uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare plan jsonb; options jsonb; result jsonb; summary text; zone text;
begin
  actor:=public.dinner_social_actor(actor);
  if not (public.ai_flag(actor,'ai_recommend') or public.ai_flag(actor,'ai_group_summary'))
    then return '{"error":"unavailable"}'; end if;
  select v into plan from jsonb_array_elements(public.meal_planner_action(actor,'','list','{}')) v where v->>'id'=meal::text;
  if plan is null then return '{"error":"unavailable"}'; end if;
  with venues as (
    select v->>'name' as name,nullif(v->>'placeId','') as place_id,n
      from jsonb_array_elements(plan->'venues') with ordinality a(v,n)
  ), candidates as (
    select r.name,(select v.place_id from venues v where lower(v.name)=lower(r.name) and v.place_id is not null
      order by v.n limit 1) as place_id,1 as priority,r.n
      from jsonb_array_elements_text(plan->'restaurants') with ordinality r(name,n)
    union all select name,place_id,2,n from venues
    union all select plan->>'restaurant',null,3,1
  ), ordered as (
    select c.*,row_number() over (partition by lower(btrim(c.name)),coalesce(c.place_id,'') order by c.priority,c.n) as occurrence
      from candidates c where nullif(btrim(c.name),'') is not null and (c.place_id is not null or not exists(
        select 1 from candidates v where lower(btrim(v.name))=lower(btrim(c.name)) and v.place_id is not null))
  ) select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name',name,'placeId',place_id)) order by priority,n),'[]')
    into options from ordered where occurrence=1;
  result:=jsonb_build_object('location',coalesce(plan->>'location',''),'dinner',options,
    'lists',coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name',i.name,'placeId',i.place_id,'listName',l.name))
      order by l.created_at,l.id,i.position,i.id) from public.meal_place_lists l join public.meal_place_list_items i on i.list_id=l.id
      where l.owner_account=actor),'[]'),
    'votes',coalesce((select jsonb_agg(jsonb_build_object('name',v->>'value','count',v->'count') order by n)
      from jsonb_array_elements(plan->'restaurantTallies') with ordinality t(v,n)),'[]'),
    'ownVotes',case when plan->'organizer'='false' and plan->'restaurantTallies'='[]'
      and jsonb_typeof(plan->'myVote'->'restaurants')='array' then coalesce((
        select jsonb_agg(name order by first_choice) from (
          select vote.name,min(vote.n) as first_choice from jsonb_array_elements_text(plan->'myVote'->'restaurants')
            with ordinality vote(name,n) where exists(select 1 from jsonb_array_elements(options) opt where opt->>'name'=vote.name)
          group by vote.name) visible),'[]') else '[]'::jsonb end,
    'signals','[]'::jsonb,'suggestions','[]'::jsonb);
  if public.ai_learning(actor) then
    result:=result||jsonb_build_object('signals',coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name',place_name,'placeId',place_id,'kind',kind)) order by created_at,id)
        from public.taste_events where account=actor and place_name is not null and kind in
          ('vote','suggest','list-save','guide-heart','dismissed','chosen')),'[]'),
      -- Historical suggestion receipts do not identify a place. Only the caller's
      -- own observed successful suggestion can supply this attribution.
      'suggestions',coalesce((select jsonb_agg(v order by n) from jsonb_array_elements(options) with ordinality a(v,n)
        where plan->'suggested'='true' and exists(select 1 from public.taste_events e where e.account=actor
          and e.meal_id=meal and e.kind='suggest' and lower(e.place_name)=lower(v->>'name'))),'[]'));
  end if;
  if plan->'agentResult'->>'status'='works' then
    select name into zone from pg_timezone_names where name=plan->>'timeZone';
    summary:=to_char((plan->'agentResult'->>'proposedTime')::timestamptz at time zone coalesce(zone,'UTC'),
      'Dy Mon FMDD, FMHH12:MI AM')||' works for the group';
  elsif plan->'agentResult'->>'status'='none' then
    summary:='None of the proposed times work for the group';
  end if;
  return result||jsonb_strip_nulls(jsonb_build_object('matcherSummary',summary));
end $$;

-- Called only after a successful existing action. Re-read the persisted option
-- to exclude fields the original action ignored or replaced. List removals are
-- supplied by the owner's already-validated social action below.
create function public.ai_signal(actor text,kind text,meal uuid,place_name text,place_id text) returns boolean
language plpgsql security definer set search_path='' as $$
declare plan public.meal_plans; response jsonb; restaurant text:=nullif(btrim(place_name),''); venue_id text:=nullif(place_id,'');
begin
  actor:=public.dinner_social_actor(actor);
  if not public.ai_learning(actor) then return false; end if;
  perform public.dinner_social_lock();
  if not public.ai_learning(actor) then return false; end if;
  if kind in ('vote','rsvp','suggest') then
    select * into plan from public.meal_plans where id=meal;
    select m.response into response from public.meal_plan_members m where m.meal_id=meal and m.account=actor;
    if plan.id is null or (plan.owner<>actor and not found) or plan.details->>'cancelled'='true' then return false; end if;
    if kind='rsvp' then
      if coalesce(plan.details->>'selectedTime','')='' or coalesce(plan.details->>'restaurant','')=''
        or coalesce(response->>'attendance','') not in ('going','maybe','declined')
        or coalesce(response->>'needsReconfirmation','false')='true' then return false; end if;
      restaurant:=plan.details->>'restaurant';
    else
      if coalesce(plan.details->>'restaurant','')<>'' or not coalesce(plan.details->'restaurants' ? restaurant,false) then return false; end if;
      if kind='vote' and not coalesce(response->'restaurants' ? restaurant,false) then return false; end if;
      if kind='suggest' and not exists(select 1 from public.meal_restaurant_suggestions
        where meal_id=meal and public.dinner_social_actor(account)=actor) then return false; end if;
    end if;
    select nullif(v->>'placeId','') into venue_id from jsonb_array_elements(plan.details->'venues') v
      where lower(v->>'name')=lower(restaurant) limit 1;
  elsif kind not in ('list-save','list-remove','guide-heart','shown','chosen','dismissed') or kind is null then return false;
  end if;
  if restaurant is null or length(restaurant)>450 or length(venue_id)>255 then return false; end if;
  insert into public.taste_events(account,kind,place_name,place_id,meal_id) values(actor,kind,restaurant,venue_id,meal);
  return true;
end $$;

create function public.ai_signals_append(actor text,meal uuid,events jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
declare item jsonb; captured boolean:=false;
begin
  actor:=public.dinner_social_actor(actor);
  if not public.ai_learning(actor) or jsonb_typeof(events) is distinct from 'array' then return false; end if;
  if jsonb_array_length(events) not between 1 and 31 then return false; end if;
  for item in select value from jsonb_array_elements(events) loop
    if item->>'kind' in ('vote','suggest','rsvp') then
      if public.ai_signal(actor,item->>'kind',meal,item->>'name',item->>'placeId') then captured:=true; end if;
    end if;
  end loop;
  return captured;
end $$;

create function public.ai_cards(actor text,meal uuid,state text,cards jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
declare card jsonb; current_card public.ai_recommendations; context jsonb; restaurant text; venue_id text; matches int;
begin
  actor:=public.dinner_social_actor(actor);
  if not public.ai_flag(actor,'ai_recommend') or coalesce(state,'') not in ('shown','dismissed','chosen')
    or jsonb_typeof(cards) is distinct from 'array' then return false; end if;
  if jsonb_array_length(cards) not between 1 and 5 or (state<>'shown' and jsonb_array_length(cards)<>1) then return false; end if;
  perform public.dinner_social_lock();
  if not public.ai_meal_visible(actor,meal) then return false; end if;
  if state='shown' then
    context:=public.ai_context(actor,meal);
    if context ? 'error' then return false; end if;
  end if;
  for card in select value from jsonb_array_elements(cards) loop
    restaurant:=nullif(btrim(card->>'name'),''); venue_id:=nullif(card->>'placeId','');
    if restaurant is null or length(restaurant)>450 or length(venue_id)>255 then raise check_violation; end if;
    if state='shown' then
      if not exists(select 1 from jsonb_array_elements((context->'dinner')||(context->'lists')) v
        where lower(btrim(v->>'name'))=lower(restaurant) and (venue_id is null or v->>'placeId'=venue_id)) then raise check_violation; end if;
      insert into public.ai_recommendations(account,meal_id,place_name,place_id,status)
        values(actor,meal,restaurant,venue_id,'shown') on conflict do nothing;
      -- A refresh of the same card preserves feedback and avoids duplicate impressions.
      if not found then continue; end if;
    else
      if state='chosen' and not exists(select 1 from public.meal_plans
        where id=meal and owner=actor and lower(btrim(details->>'restaurant'))=lower(restaurant)) then raise check_violation; end if;
      select count(*) into matches from public.ai_recommendations r where r.account=actor and r.meal_id=meal
        and lower(r.place_name)=lower(restaurant) and (r.place_id=venue_id or venue_id is null);
      if matches<>1 then raise check_violation; end if;
      select * into current_card from public.ai_recommendations r where r.account=actor and r.meal_id=meal
        and lower(r.place_name)=lower(restaurant) and (r.place_id=venue_id or venue_id is null) for update;
      if current_card.status=state then continue; end if;
      if current_card.status='chosen' then raise check_violation; end if;
      update public.ai_recommendations set status=state,updated_at=now() where id=current_card.id;
      restaurant:=current_card.place_name; venue_id:=current_card.place_id;
    end if;
    perform public.ai_signal(actor,state,meal,restaurant,venue_id);
  end loop;
  return true;
exception when check_violation then return false;
end $$;

revoke all on function public.ai_context(text,uuid),public.ai_signal(text,text,uuid,text,text),public.ai_cards(text,uuid,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.ai_context(text,uuid),public.ai_signal(text,text,uuid,text,text),public.ai_cards(text,uuid,text,jsonb)
  to service_role;
revoke all on function public.ai_signals_append(text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.ai_signals_append(text,uuid,jsonb) to service_role;
