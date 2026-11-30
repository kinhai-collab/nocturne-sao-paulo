-- Add an explicit private-information reason without changing prior social behavior.
alter table public.dinner_abuse_reports drop constraint dinner_abuse_reports_reason_check;
alter table public.dinner_abuse_reports add constraint dinner_abuse_reports_reason_check
  check(reason in ('spam','harassment','impersonation','private_info','other'));

create or replace function public.meal_social_before_suggestions(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare conn public.dinner_connections; g public.saved_groups; plan public.meal_plans;
  peer text; selected text[]; ident uuid; additions integer; result jsonb;
  unavailable constant jsonb:='{"error":"unavailable"}';
  selection_error constant jsonb:='{"error":"selection_unavailable"}';
begin
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  perform public.dinner_social_prune();
  if actor is null or btrim(actor)='' then return unavailable; end if;
  -- Display names refresh only from authenticated names, never from supplied peer fields.
  update public.dinner_connections set name_a=left(actor_name,100) where state='active' and account_a=actor and name_a is distinct from left(actor_name,100);
  update public.dinner_connections set name_b=left(actor_name,100) where state='active' and account_b=actor and name_b is distinct from left(actor_name,100);
  if operation='connections-list' then
    return coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id) from (
      select id,case when account_a=actor then name_b else name_a end name from public.dinner_connections
      where actor in (account_a,account_b) and state='active' and not public.dinner_pair_blocked(account_a,account_b)
      order by name,id limit 200) s),'[]');
  elsif operation='blocks-list' then
    return coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id) from (
      select c.id,case when c.account_a=actor then c.name_b else c.name_a end name
        from public.dinner_blocks b join public.dinner_connections c on c.account_a=least(b.blocker_account,b.blocked_account)
        and c.account_b=greatest(b.blocker_account,b.blocked_account) where b.blocker_account=actor order by name,c.id limit 200) s),'[]');
  elsif operation in ('connection-remove','block','unblock','stop-inclusion','allow-inclusion','report') then
    if payload ? 'id' then
      select * into conn from public.dinner_connections where id=(payload->>'id')::uuid and actor in (account_a,account_b);
      if not found then
        if operation in ('connection-remove','block','unblock','stop-inclusion','allow-inclusion') then return '{"ok":true}'; end if;
        return unavailable;
      end if;
      peer:=case when conn.account_a=actor then conn.account_b else conn.account_a end;
    elsif operation<>'report' then return unavailable;
    end if;
    if operation in ('connection-remove','block') then
      if operation='block' then insert into public.dinner_blocks values(actor,peer,now()) on conflict do nothing; end if;
      perform public.dinner_disconnect(actor,peer);
      if operation='block' then
        delete from public.dinner_invitation_targets where
          (host_account=actor and target_account=peer) or (host_account=peer and target_account=actor);
      end if;
    elsif operation='unblock' then
      delete from public.dinner_blocks where blocker_account=actor and blocked_account=peer;
    elsif operation='stop-inclusion' then
      with changed as (
        delete from public.saved_group_members m using public.saved_groups sg
        where m.saved_group_id=sg.id and sg.owner_account=peer and m.member_account=actor returning m.saved_group_id
      ) update public.saved_groups set version=version+1,updated_at=now() where id in (select saved_group_id from changed);
      insert into public.saved_group_exclusions(owner_account,member_account) values(peer,actor) on conflict do nothing;
    elsif operation='allow-inclusion' then
      delete from public.saved_group_exclusions where owner_account=peer and member_account=actor;
    elsif operation='report' then
      if coalesce(payload->>'reason','') not in ('spam','harassment','impersonation','private_info','other') or length(coalesce(payload->>'text',''))>500 then return unavailable; end if;
      if payload ? 'mealId' then
        select * into plan from public.meal_plans where id=(payload->>'mealId')::uuid and
          (owner=actor or exists(select 1 from public.meal_plan_members m where m.meal_id=meal_plans.id and m.account=actor)
            or exists(select 1 from public.dinner_invitation_targets t where t.meal_id=meal_plans.id and t.target_account=actor));
        if not found then return unavailable; end if;
      end if;
      if not public.dinner_social_quota(actor,'report',1,10) then return unavailable; end if;
      insert into public.dinner_abuse_reports(reporter_account,subject_account,connection_id,meal_id,reason,text)
        values(actor,coalesce(peer,nullif(plan.owner,actor)),conn.id,plan.id,payload->>'reason',payload->>'text') returning id into ident;
      return jsonb_build_object('ok',true,'receipt',ident);
    end if;
    return '{"ok":true}';
  elsif operation='groups-list' then
    return coalesce((select jsonb_agg(jsonb_build_object('id',sg.id,'title',sg.title,'version',sg.version,'members',
      coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'name',case when c.account_a=actor then c.name_b else c.name_a end)
        order by case when c.account_a=actor then c.name_b else c.name_a end,c.id)
        from public.saved_group_members m join public.dinner_connections c on c.id=m.connection_id
        where m.saved_group_id=sg.id and c.state='active' and not public.dinner_pair_blocked(c.account_a,c.account_b)),'[]'::jsonb)) order by sg.title,sg.id)
      from public.saved_groups sg where sg.owner_account=actor),'[]');
  elsif operation='group-create' then
    if length(btrim(coalesce(payload->>'title',''))) not between 1 and 60 or length(payload->>'title')>60 then return unavailable; end if;
    if (select count(*) from public.saved_groups where owner_account=actor)>=50 then return unavailable; end if;
    insert into public.saved_groups(owner_account,title) values(actor,btrim(payload->>'title')) returning * into g;
    return jsonb_build_object('id',g.id,'version',g.version);
  elsif operation in ('group-rename','group-delete','group-set-members') then
    select * into g from public.saved_groups where id=(payload->>'id')::uuid and owner_account=actor for update;
    if not found then return unavailable; end if;
    if operation='group-delete' then delete from public.saved_groups where id=g.id; return '{"ok":true}'; end if;
    if g.version is distinct from (payload->>'version')::integer then return '{"error":"stale"}'; end if;
    if operation='group-rename' then
      if length(btrim(coalesce(payload->>'title',''))) not between 1 and 60 or length(payload->>'title')>60 then return unavailable; end if;
      update public.saved_groups set title=btrim(payload->>'title') where id=g.id;
    else
      selected:=public.dinner_selection(actor,payload->'members','[]',true);
      if selected is null then return selection_error; end if;
      delete from public.saved_group_members where saved_group_id=g.id and not(member_account=any(selected));
      insert into public.saved_group_members(saved_group_id,member_account,connection_id)
        select g.id,s,c.id from unnest(selected) s join public.dinner_connections c
          on c.account_a=least(actor,s) and c.account_b=greatest(actor,s) on conflict do nothing;
    end if;
    update public.saved_groups set version=version+1,updated_at=now() where id=g.id returning * into g;
    return jsonb_build_object('id',g.id,'version',g.version);
  elsif operation='invitations-list' then
    return coalesce((select jsonb_agg(v order by created_at desc) from (
      select jsonb_build_object('invite',p.invite,'hostName',p.details->>'hostName','title',p.details->>'title') v,p.created_at
      from public.dinner_invitation_targets t join public.meal_plans p on p.id=t.meal_id
      where t.target_account=actor and t.state='invited' and public.dinner_social_open(p.details)
        and (t.expires_at is null or t.expires_at>now()) and not public.dinner_pair_blocked(actor,p.owner)
        and not exists(select 1 from public.meal_plan_members m where m.meal_id=p.id and m.account=actor)
      order by p.created_at desc limit 200) s),'[]');
  elsif operation in ('targets-list','targets-set') then
    select * into plan from public.meal_plans where id=(payload->>'mealId')::uuid and owner=actor for update;
    if not found then return unavailable; end if;
    if operation='targets-set' then
      if not public.dinner_social_open(plan.details) then return unavailable; end if;
      selected:=public.dinner_selection(actor,payload->'targets');
      if selected is null or exists(select 1 from unnest(selected) s join public.meal_plan_members m on m.meal_id=plan.id
        where public.dinner_pair_blocked(s,m.account)) then return selection_error; end if;
      select count(*) into additions from unnest(selected) s where not exists(
        select 1 from public.dinner_invitation_targets t where t.meal_id=plan.id and t.target_account=s);
      if not public.dinner_social_quota(actor,'target',additions,50) then return selection_error; end if;
      perform public.dinner_targets_write(plan.id,actor,selected);
      return '{"ok":true}';
    end if;
    return coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'name',case when c.account_a=actor then c.name_b else c.name_a end,'state',t.state)
      order by case when c.account_a=actor then c.name_b else c.name_a end,c.id)
      from public.dinner_invitation_targets t join public.dinner_connections c on c.id=t.connection_id
      where t.meal_id=plan.id and c.state='active' and not public.dinner_pair_blocked(c.account_a,c.account_b)),'[]');
  end if;
  return unavailable;
exception when invalid_text_representation or numeric_value_out_of_range then return unavailable;
end $$;

-- Resolve link possession only when a report is submitted; viewing needs no grant.
alter function public.meal_social_action(text,text,text,jsonb) rename to meal_social_before_reports;
create function public.meal_social_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare plan public.meal_plans; ident uuid;
  unavailable constant jsonb:='{"error":"unavailable"}';
begin
  if operation<>'report' then
    return public.meal_social_before_reports(actor,actor_name,operation,payload);
  end if;
  if (payload ? 'id')::integer+(payload ? 'mealId')::integer+(payload ? 'invite')::integer>1 then return unavailable; end if;
  if not(payload ? 'mealId' or payload ? 'invite') then
    return public.meal_social_before_reports(actor,actor_name,operation,payload);
  end if;
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if actor is null or btrim(actor)='' then return unavailable; end if;
  perform public.dinner_social_prune();
  if coalesce(payload->>'reason','') not in ('spam','harassment','impersonation','private_info','other')
    or length(coalesce(payload->>'text',''))>500 then return unavailable; end if;
  if payload ? 'invite' then
    select * into plan from public.meal_plans where invite=(payload->>'invite')::uuid;
  else
    select * into plan from public.meal_plans where id=(payload->>'mealId')::uuid;
  end if;
  if not found or public.dinner_social_actor(plan.owner)=actor then return unavailable; end if;
  if not(payload ? 'invite') and not exists(select 1 from public.meal_plan_members m where m.meal_id=plan.id and public.dinner_social_actor(m.account)=actor)
    and not exists(select 1 from public.dinner_invitation_targets t where t.meal_id=plan.id and public.dinner_social_actor(t.target_account)=actor)
    then return unavailable; end if;
  if not public.dinner_social_quota(actor,'report',1,10) then return unavailable; end if;
  insert into public.dinner_abuse_reports(reporter_account,subject_account,meal_id,reason,text)
    values(actor,public.dinner_social_actor(plan.owner),plan.id,payload->>'reason',payload->>'text') returning id into ident;
  return jsonb_build_object('ok',true,'receipt',ident);
exception when invalid_text_representation or numeric_value_out_of_range then return unavailable;
end $$;

revoke all on function public.meal_social_before_suggestions(text,text,text,jsonb),
  public.meal_social_before_reports(text,text,text,jsonb), public.meal_social_action(text,text,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.meal_social_before_suggestions(text,text,text,jsonb),
  public.meal_social_before_reports(text,text,text,jsonb), public.meal_social_action(text,text,text,jsonb)
  to service_role;
