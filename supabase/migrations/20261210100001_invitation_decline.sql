-- A response to a direct invitation lives on the target. Joining the dinner
-- remains an explicit action and can still promote this target to 'joined'.
alter table public.dinner_invitation_targets drop constraint dinner_invitation_targets_state_check;
alter table public.dinner_invitation_targets add constraint dinner_invitation_targets_state_check
  check (state in ('invited','declined','joined'));

alter function public.meal_social_action(text,text,text,jsonb) rename to meal_social_before_invitation_decline;
create function public.meal_social_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  invite_code uuid;
  target_meal uuid;
  target_state text;
  result jsonb;
  unavailable constant jsonb := '{"error":"unavailable"}';
begin
  if operation is distinct from 'invitation-decline' then
    result := public.meal_social_before_invitation_decline(actor,actor_name,operation,payload);
    -- Only the authorized host receives an array. Keep its named, active
    -- targets and append just the RSVP for a suppressed relationship.
    if operation='targets-list' and jsonb_typeof(result)='array' then
      select result || coalesce(jsonb_agg('{"state":"declined"}'::jsonb),'[]'::jsonb) into result
        from public.dinner_invitation_targets t
        join public.dinner_connections c on c.id=t.connection_id
        where t.meal_id=(payload->>'mealId')::uuid and t.state='declined' and c.state='pending'
          and not public.dinner_pair_blocked(actor,t.target_account);
    end if;
    return result;
  end if;

  begin
    invite_code := (payload->>'invite')::uuid;
  exception when invalid_text_representation then return unavailable;
  end;
  -- Join, removal, blocking, target edits and account linking use this lock.
  perform public.dinner_social_lock();
  actor := public.dinner_social_actor(actor);
  if nullif(btrim(actor),'') is null then return unavailable; end if;
  -- Match invitations-list eligibility, including listed invitations whose
  -- connection became private when two sign-in identities were merged.
  select t.meal_id,t.state into target_meal,target_state
    from public.meal_plans p
    join public.dinner_invitation_targets t on t.meal_id=p.id and t.target_account=actor
    where p.invite=invite_code and t.state in ('invited','declined')
      and public.dinner_social_open(p.details) and (t.expires_at is null or t.expires_at>now())
      and not public.dinner_pair_blocked(actor,p.owner)
      and not exists (select 1 from public.meal_plan_members m where m.meal_id=p.id and m.account=actor)
    for update of t;
  if not found then return unavailable; end if;
  if target_state='invited' then
    update public.dinner_invitation_targets set state='declined'
      where meal_id=target_meal and target_account=actor;
  end if;
  return '{"ok":true}';
end $$;

revoke all on function public.meal_social_action(text,text,text,jsonb),
  public.meal_social_before_invitation_decline(text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.meal_social_action(text,text,text,jsonb),
  public.meal_social_before_invitation_decline(text,text,text,jsonb) to service_role;

-- Both account aliases may have been invited. Merge their most advanced
-- response, keeping a joined membership or an explicit decline on either side.
do $migration$
declare
  definition text := pg_get_functiondef('public.dinner_social_rekey()'::regprocedure);
  previous text := $old$when 'joined' in (t.state,excluded.state) then 'joined' else 'invited'$old$;
  replacement text := $new$when 'joined' in (t.state,excluded.state) then 'joined'
        when 'declined' in (t.state,excluded.state) then 'declined' else 'invited'$new$;
begin
  if strpos(definition,previous)=0 then raise exception 'Expected invitation merge is missing'; end if;
  execute replace(definition,previous,replacement);
end $migration$;

-- Removing an active connection withdraws its unjoined targets. An old
-- declined target must not outlive the connection and affect future admission.
do $migration$
declare
  definition text := pg_get_functiondef('public.dinner_disconnect(text,text)'::regprocedure);
  previous text := $old$t.state='invited'$old$;
begin
  if strpos(definition,previous)=0 then raise exception 'Expected invitation removal is missing'; end if;
  execute replace(definition,previous,$new$t.state in ('invited','declined')$new$);
end $migration$;
