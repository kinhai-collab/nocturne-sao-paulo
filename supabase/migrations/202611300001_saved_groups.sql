-- Private address lists only. No scheduling inputs or inherited dinner authority.
create table public.dinner_connections (
  id uuid primary key default gen_random_uuid(),
  account_a text not null, account_b text not null,
  name_a text not null, name_b text not null,
  state text not null check (state in ('pending','active','removed')),
  acknowledged_a_at timestamptz, acknowledged_b_at timestamptz,
  policy_version integer not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique(account_a,account_b), check(account_a<account_b)
);
create table public.dinner_connection_events (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references public.dinner_connections on delete cascade,
  source_meal uuid references public.meal_plans on delete set null,
  kind text not null check(kind='join'), created_at timestamptz not null default now(),
  unique(connection_id,source_meal,kind)
);
create table public.saved_groups (
  id uuid primary key default gen_random_uuid(), owner_account text not null,
  title text not null check(length(btrim(title)) between 1 and 60),
  sharing_mode text not null default 'private' check(sharing_mode='private'),
  version integer not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index saved_groups_owner on public.saved_groups(owner_account);
create index dinner_connections_endpoint_b on public.dinner_connections(account_b);
create table public.saved_group_members (
  saved_group_id uuid not null references public.saved_groups on delete cascade,
  member_account text not null,
  connection_id uuid not null references public.dinner_connections on delete cascade,
  required_default boolean not null default false,
  name_sharing_consent_version integer, name_sharing_consented_at timestamptz,
  primary key(saved_group_id,member_account)
);
create table public.saved_group_exclusions (
  owner_account text not null, member_account text not null,
  scope text not null default 'owner' check(scope='owner'),
  group_id uuid references public.saved_groups on delete cascade,
  revoked_at timestamptz not null default now(),
  primary key(owner_account,member_account,scope), check(owner_account<>member_account)
);
create table public.saved_group_shares (
  group_id uuid not null references public.saved_groups on delete cascade,
  viewer_account text not null, grant_version integer not null, expires_at timestamptz,
  primary key(group_id,viewer_account)
);
create table public.dinner_invitation_targets (
  meal_id uuid not null references public.meal_plans on delete cascade,
  target_account text not null, host_account text not null,
  connection_id uuid not null references public.dinner_connections on delete cascade,
  placeholder_id uuid not null default gen_random_uuid(),
  state text not null default 'invited' check(state in ('invited','joined')),
  expires_at timestamptz, created_at timestamptz not null default now(),
  primary key(meal_id,target_account), check(host_account<>target_account)
);
create index dinner_targets_recipient on public.dinner_invitation_targets(target_account);
create table public.dinner_blocks (
  blocker_account text not null, blocked_account text not null,
  created_at timestamptz not null default now(),
  primary key(blocker_account,blocked_account), check(blocker_account<>blocked_account)
);
create table public.dinner_abuse_reports (
  id uuid primary key default gen_random_uuid(), reporter_account text not null, subject_account text,
  connection_id uuid references public.dinner_connections on delete set null,
  meal_id uuid references public.meal_plans on delete set null,
  reason text not null check(reason in ('spam','harassment','impersonation','other')),
  text text check(length(text)<=500), status text not null default 'open' check(status in ('open','closed')),
  created_at timestamptz not null default now(), closed_at timestamptz
);
create table public.dinner_social_limits (
  account text not null, kind text not null, bucket timestamptz not null, used integer not null,
  primary key(account,kind,bucket)
);
create index saved_members_connection on public.saved_group_members(connection_id);
create index dinner_targets_connection on public.dinner_invitation_targets(connection_id);
create index dinner_events_source on public.dinner_connection_events(source_meal);
create index dinner_events_retention on public.dinner_connection_events(created_at);
create index dinner_reports_connection on public.dinner_abuse_reports(connection_id);
create index dinner_reports_meal on public.dinner_abuse_reports(meal_id);
create index dinner_reports_retention on public.dinner_abuse_reports(closed_at) where status='closed';
create index dinner_limits_retention on public.dinner_social_limits(bucket);

-- One transaction lock orders social writes, including link/join, before dinner locks.
-- This intentionally favors straightforward race-free semantics over write throughput.
create function public.dinner_social_lock() returns void language sql set search_path='' as $$
  select pg_advisory_xact_lock(611300001)
$$;
create function public.dinner_social_quota(who text, what text, amount integer, maximum integer, minute boolean default false)
returns boolean language plpgsql set search_path='' as $$
declare b timestamptz; n integer;
begin
  if amount=0 then return true; end if;
  if amount<0 or amount>maximum then return false; end if;
  b:=date_trunc(case when minute then 'minute' else 'day' end,clock_timestamp() at time zone 'UTC') at time zone 'UTC';
  insert into public.dinner_social_limits as q(account,kind,bucket,used) values(who,what,b,amount)
    on conflict(account,kind,bucket) do update set used=q.used+excluded.used
    where q.used+excluded.used<=maximum returning used into n;
  return n is not null and n<=maximum;
end $$;

create function public.dinner_pair_blocked(a text,b text) returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from public.dinner_blocks where
    (blocker_account=a and blocked_account=b) or (blocker_account=b and blocked_account=a))
$$;
-- Dinner closure is read only as an eligibility predicate; never copied into social data.
create function public.dinner_social_open(d jsonb) returns boolean
language plpgsql stable set search_path='' as $$
declare selected_at timestamptz; duration_minutes integer;
begin
  if coalesce(d->>'cancelled','false')='true' then return false; end if;
  -- Old JSON was not always validated. Parse each field independently.
  begin
    selected_at:=nullif(d->>'selectedTime','')::timestamptz;
  exception when others then selected_at:=null;
  end;
  begin
    duration_minutes:=coalesce((d->>'duration')::int,90);
  exception when others then duration_minutes:=90;
  end;
  -- Subtract from now rather than adding to a possibly near-limit legacy date.
  return selected_at is null or selected_at>now()-make_interval(mins=>duration_minutes);
end
$$;
-- Re-resolve a canonical identity after obtaining the lock: an edge request may
-- have resolved its identity just before a concurrent account link committed.
create function public.dinner_social_actor(who text) returns text
language sql stable set search_path='' as $$
  select coalesce((select google_sub from public.meal_microsoft_links where 'microsoft:'||microsoft_sub=who),who)
$$;
create function public.dinner_social_prune() returns void
language plpgsql set search_path='' as $$
begin
  -- Operational expiry timestamps never copy dinner times or private ballots.
  update public.dinner_invitation_targets t set expires_at=now() from public.meal_plans p
    where p.id=t.meal_id and t.expires_at is null and not public.dinner_social_open(p.details);
  delete from public.dinner_connection_events where created_at<now()-interval '90 days';
  delete from public.dinner_abuse_reports where status='closed' and closed_at<now()-interval '90 days';
  delete from public.dinner_social_limits where bucket<now()-interval '2 days';
end $$;
create function public.dinner_social_closed() returns trigger
language plpgsql set search_path='' as $$
begin
  if not public.dinner_social_open(new.details) then
    update public.dinner_invitation_targets set expires_at=coalesce(expires_at,now()) where meal_id=new.id;
  end if;
  return new;
end $$;
create trigger dinner_social_closed after update of details on public.meal_plans
  for each row execute function public.dinner_social_closed();
create function public.dinner_disconnect(a text,b text) returns void
language plpgsql set search_path='' as $$
begin
  update public.dinner_connections set state='removed',updated_at=now()
    where account_a=least(a,b) and account_b=greatest(a,b);
  with changed as (
    delete from public.saved_group_members m using public.saved_groups g
      where m.saved_group_id=g.id and ((g.owner_account=a and m.member_account=b) or (g.owner_account=b and m.member_account=a))
      returning m.saved_group_id
  ) update public.saved_groups set version=version+1,updated_at=now() where id in (select saved_group_id from changed);
  -- Historical joined participation remains; only unclaimed future invitations are removed.
  delete from public.dinner_invitation_targets t using public.meal_plans p
    where t.meal_id=p.id and t.state='invited' and public.dinner_social_open(p.details)
      and ((t.host_account=a and t.target_account=b) or (t.host_account=b and t.target_account=a));
end $$;

-- Resolve opaque handles, never names/accounts supplied by clients. NULL means generic failure.
create function public.dinner_selection(who text, handles jsonb, groups jsonb default '[]', for_group boolean default false)
returns text[] language plpgsql set search_path='' as $$
declare ids uuid[]; selected text[]; gid text;
begin
  if coalesce(jsonb_typeof(handles),'null')<>'array' or jsonb_array_length(handles)>11 or
     coalesce(jsonb_typeof(groups),'null')<>'array' or jsonb_array_length(groups)>50 then return null; end if;
  for gid in select jsonb_array_elements_text(groups) loop
    if not exists(select 1 from public.saved_groups where id=gid::uuid and owner_account=who) then return null; end if;
  end loop;
  select coalesce(array_agg(distinct h::uuid),'{}'::uuid[]) into ids from (
    select jsonb_array_elements_text(handles) h union all
    select m.connection_id::text from public.saved_group_members m
      where m.saved_group_id in (select value::uuid from jsonb_array_elements_text(groups))
  ) s;
  if cardinality(ids)>11 then return null; end if;
  if exists(select 1 from unnest(ids) h left join public.dinner_connections c on c.id=h
    where c.id is null or who not in (c.account_a,c.account_b) or c.state<>'active'
      or public.dinner_pair_blocked(c.account_a,c.account_b)
      or (for_group and exists(select 1 from public.saved_group_exclusions e where e.owner_account=who
        and e.member_account=case when c.account_a=who then c.account_b else c.account_a end))) then return null; end if;
  select coalesce(array_agg(case when account_a=who then account_b else account_a end),'{}'::text[])
    into selected from public.dinner_connections where id=any(ids);
  -- A private address list may contain mutually blocked people; a dinner cannot co-target them.
  if not for_group and exists(select 1 from unnest(selected) a cross join unnest(selected) b
    where a<>b and public.dinner_pair_blocked(a,b)) then return null; end if;
  return selected;
exception when invalid_text_representation then return null;
end $$;

create function public.dinner_targets_write(meal uuid, who text, selected text[]) returns void
language plpgsql set search_path='' as $$
begin
  delete from public.dinner_invitation_targets where meal_id=meal and not(target_account=any(selected));
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id,state)
    select meal,who,s,c.id,case when exists(select 1 from public.meal_plan_members m where m.meal_id=meal and m.account=s) then 'joined' else 'invited' end
    from unnest(selected) s join public.dinner_connections c on c.account_a=least(who,s) and c.account_b=greatest(who,s)
    on conflict(meal_id,target_account) do nothing;
end $$;

create function public.meal_social_action(actor text, actor_name text, operation text, payload jsonb)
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
  update public.dinner_connections set name_a=left(actor_name,100) where account_a=actor and name_a is distinct from left(actor_name,100);
  update public.dinner_connections set name_b=left(actor_name,100) where account_b=actor and name_b is distinct from left(actor_name,100);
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
      if coalesce(payload->>'reason','') not in ('spam','harassment','impersonation','other') or length(coalesce(payload->>'text',''))>500 then return unavailable; end if;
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
        where m.saved_group_id=sg.id),'[]'::jsonb)) order by sg.title,sg.id)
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
      from public.dinner_invitation_targets t join public.dinner_connections c on c.id=t.connection_id where t.meal_id=plan.id),'[]');
  end if;
  return unavailable;
exception when invalid_text_representation or numeric_value_out_of_range then return unavailable;
end $$;

alter function public.meal_planner_action(text,text,text,jsonb) rename to meal_planner_before_social;
create function public.meal_planner_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p public.meal_plans; c public.dinner_connections; selected text[]; result jsonb; connected boolean:=false;
  unavailable constant jsonb:='{"error":"This invite is unavailable."}';
begin
  if operation in ('create','join','manage') then
    perform public.dinner_social_lock();
    actor:=public.dinner_social_actor(actor);
    perform public.dinner_social_prune();
  end if;
  if operation='create' then
    selected:=public.dinner_selection(actor,coalesce(payload->'targets','[]'),coalesce(payload->'groups','[]'));
    if selected is null then return '{"error":"selection_unavailable"}'; end if;
    if not public.dinner_social_quota(actor,'target',cardinality(selected),50) then return '{"error":"selection_unavailable"}'; end if;
    result:=public.meal_planner_before_social(actor,actor_name,operation,payload-'targets'-'groups');
    if not(result ? 'error') then perform public.dinner_targets_write((result->>'id')::uuid,actor,selected); end if;
    return result;
  elsif operation='join' then
    if not public.dinner_social_quota(actor,'join',1,10,true) then return unavailable; end if;
    select * into p from public.meal_plans where invite=(payload->>'invite')::uuid for update;
    if not found then return public.meal_planner_before_social(actor,actor_name,operation,payload-'connect'); end if;
    if not public.dinner_social_open(p.details) then
      result:=public.meal_planner_before_social(actor,actor_name,operation,payload-'connect');
      if result ? 'error' then return result; end if;
      return result||'{"connected":false}'::jsonb;
    end if;
    -- Blocking prevents new participation; existing members retain idempotent joins.
    if not exists(select 1 from public.meal_plan_members where meal_id=p.id and account=actor) and
      (public.dinner_pair_blocked(actor,p.owner) or exists(
      select 1 from public.meal_plan_members m where m.meal_id=p.id and public.dinner_pair_blocked(actor,m.account)) or exists(
      select 1 from public.dinner_invitation_targets t where t.meal_id=p.id and public.dinner_pair_blocked(actor,t.target_account))) then return unavailable; end if;
    result:=public.meal_planner_before_social(actor,actor_name,operation,payload-'connect');
    if result ? 'error' then return result; end if;
    update public.dinner_invitation_targets set state='joined' where meal_id=p.id and target_account=actor;
    if actor<>p.owner and payload->'connect'='1'::jsonb and not public.dinner_pair_blocked(actor,p.owner) then
      select * into c from public.dinner_connections where account_a=least(actor,p.owner) and account_b=greatest(actor,p.owner);
      if not found then
        -- Check both quotas before consuming either. All writers hold the social lock.
        if not exists(select 1 from public.dinner_social_limits where account in (actor,p.owner) and kind='connection'
          and bucket=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC' and used>=20) then
          perform public.dinner_social_quota(actor,'connection',1,20);
          perform public.dinner_social_quota(p.owner,'connection',1,20);
          insert into public.dinner_connections(account_a,account_b,name_a,name_b,state,acknowledged_a_at,acknowledged_b_at)
            values(least(actor,p.owner),greatest(actor,p.owner),case when actor<p.owner then left(actor_name,100) else coalesce(p.details->>'hostName','Your host') end,
              case when actor<p.owner then coalesce(p.details->>'hostName','Your host') else left(actor_name,100) end,'active',now(),now()) returning * into c;
        end if;
      end if;
      if c.state='active' then
        connected:=true;
        update public.dinner_connections set name_a=case when account_a=actor then left(actor_name,100) else name_a end,
          name_b=case when account_b=actor then left(actor_name,100) else name_b end,updated_at=now() where id=c.id;
        insert into public.dinner_connection_events(connection_id,source_meal,kind) values(c.id,p.id,'join') on conflict do nothing;
      end if;
    end if;
    return result||jsonb_build_object('connected',connected);
  end if;
  return public.meal_planner_before_social(actor,actor_name,operation,payload);
end $$;

-- Re-key in the existing link transaction. Existing Google records win display names;
-- removed pairs and directional blocks always survive alias deduplication.
create function public.dinner_social_rekey() returns trigger
language plpgsql security definer set search_path='' as $$
declare old_account text:='microsoft:'||new.microsoft_sub; new_account text:=new.google_sub;
  r public.dinner_connections; dest public.dinner_connections; a text; b text; changed_groups uuid[];
begin
  perform public.dinner_social_lock();
  select array_agg(distinct g.id) into changed_groups from public.saved_groups g
    left join public.saved_group_members m on m.saved_group_id=g.id
    left join public.dinner_connections c on c.id=m.connection_id
    where g.owner_account=old_account or m.member_account=old_account or old_account in(c.account_a,c.account_b);
  for r in select * from public.dinner_connections where old_account in (account_a,account_b) order by id loop
    a:=case when r.account_a=old_account then new_account else r.account_a end;
    b:=case when r.account_b=old_account then new_account else r.account_b end;
    if a=b then delete from public.dinner_connections where id=r.id; continue; end if;
    select * into dest from public.dinner_connections where account_a=least(a,b) and account_b=greatest(a,b);
    if found then
      update public.dinner_connections set state=case when 'removed' in (state,r.state) then 'removed'
        when 'pending' in (state,r.state) then 'pending' else 'active' end,
        acknowledged_a_at=coalesce(acknowledged_a_at,case when a<b then r.acknowledged_a_at else r.acknowledged_b_at end),
        acknowledged_b_at=coalesce(acknowledged_b_at,case when a<b then r.acknowledged_b_at else r.acknowledged_a_at end),
        updated_at=now() where id=dest.id;
      update public.saved_group_members set connection_id=dest.id where connection_id=r.id;
      update public.dinner_invitation_targets set connection_id=dest.id where connection_id=r.id;
      update public.dinner_abuse_reports set connection_id=dest.id where connection_id=r.id;
      insert into public.dinner_connection_events(connection_id,source_meal,kind,created_at)
        select dest.id,source_meal,kind,created_at from public.dinner_connection_events where connection_id=r.id on conflict do nothing;
      delete from public.dinner_connections where id=r.id;
    else
      update public.dinner_connections set account_a=least(a,b),account_b=greatest(a,b),
        name_a=case when a<b then r.name_a else r.name_b end,name_b=case when a<b then r.name_b else r.name_a end,
        acknowledged_a_at=case when a<b then r.acknowledged_a_at else r.acknowledged_b_at end,
        acknowledged_b_at=case when a<b then r.acknowledged_b_at else r.acknowledged_a_at end where id=r.id;
    end if;
  end loop;
  update public.saved_groups set owner_account=new_account where owner_account=old_account;
  insert into public.saved_group_members as m(saved_group_id,member_account,connection_id,required_default)
    select saved_group_id,new_account,connection_id,required_default from public.saved_group_members where member_account=old_account
    on conflict(saved_group_id,member_account) do update set required_default=m.required_default or excluded.required_default;
  delete from public.saved_group_members where member_account=old_account;
  insert into public.saved_group_exclusions(owner_account,member_account,scope,revoked_at)
    select case when owner_account=old_account then new_account else owner_account end,
      case when member_account=old_account then new_account else member_account end,scope,revoked_at
      from public.saved_group_exclusions where old_account in (owner_account,member_account)
        and (case when owner_account=old_account then new_account else owner_account end)<>
          (case when member_account=old_account then new_account else member_account end) on conflict do nothing;
  delete from public.saved_group_exclusions where old_account in (owner_account,member_account);
  delete from public.dinner_invitation_targets where
    (case when host_account=old_account then new_account else host_account end)=
    (case when target_account=old_account then new_account else target_account end);
  update public.dinner_invitation_targets set host_account=new_account where host_account=old_account;
  insert into public.dinner_invitation_targets as t(meal_id,target_account,host_account,connection_id,state,expires_at,created_at)
    select meal_id,new_account,host_account,connection_id,state,expires_at,created_at
      from public.dinner_invitation_targets where target_account=old_account
    on conflict(meal_id,target_account) do update set state=case when 'joined' in (t.state,excluded.state) then 'joined' else 'invited' end,
      expires_at=least(t.expires_at,excluded.expires_at);
  delete from public.dinner_invitation_targets where target_account=old_account;
  insert into public.dinner_blocks(blocker_account,blocked_account,created_at)
    select case when blocker_account=old_account then new_account else blocker_account end,
      case when blocked_account=old_account then new_account else blocked_account end,created_at
      from public.dinner_blocks where old_account in (blocker_account,blocked_account)
        and (case when blocker_account=old_account then new_account else blocker_account end)<>
          (case when blocked_account=old_account then new_account else blocked_account end) on conflict do nothing;
  delete from public.dinner_blocks where old_account in (blocker_account,blocked_account);
  update public.dinner_abuse_reports set reporter_account=new_account where reporter_account=old_account;
  update public.dinner_abuse_reports set subject_account=new_account where subject_account=old_account;
  insert into public.dinner_social_limits as q(account,kind,bucket,used)
    select new_account,kind,bucket,used from public.dinner_social_limits where account=old_account
    on conflict(account,kind,bucket) do update set used=q.used+excluded.used;
  delete from public.dinner_social_limits where account=old_account;
  -- Reapply stricter merged permissions without rewriting dinner membership.
  for r in select * from public.dinner_connections where new_account in(account_a,account_b)
    and (state='removed' or public.dinner_pair_blocked(account_a,account_b)) loop
    perform public.dinner_disconnect(r.account_a,r.account_b);
  end loop;
  delete from public.dinner_invitation_targets where new_account in(host_account,target_account)
    and public.dinner_pair_blocked(host_account,target_account);
  with changed as (
    delete from public.saved_group_members m using public.saved_groups g
      where m.saved_group_id=g.id and (g.owner_account=new_account or m.member_account=new_account)
        and (g.owner_account=m.member_account or exists(
        select 1 from public.saved_group_exclusions e where e.owner_account=g.owner_account and e.member_account=m.member_account))
      returning m.saved_group_id
  ) update public.saved_groups set version=version+1,updated_at=now() where id in (select saved_group_id from changed);
  update public.saved_groups set version=version+1,updated_at=now() where id=any(changed_groups);
  return new;
end $$;
create trigger dinner_social_rekey after insert on public.meal_microsoft_links for each row execute function public.dinner_social_rekey();

-- Acquire the shared lock before the legacy provider/account locks, also for retries.
alter function public.meal_microsoft_action(text,text,text,jsonb,text) rename to meal_microsoft_before_social;
create function public.meal_microsoft_action(ms_sub text, actor_name text, operation text, payload jsonb, verified_google_sub text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  perform public.dinner_social_lock();
  return public.meal_microsoft_before_social(ms_sub,actor_name,operation,payload,verified_google_sub);
end $$;

-- No browser policies. Helpers are service-only too; SECURITY DEFINER commands
-- perform all authorization because service_role bypasses RLS.
do $$
declare n text; f regprocedure;
begin
  foreach n in array array['dinner_connections','dinner_connection_events','saved_groups','saved_group_members',
    'saved_group_exclusions','saved_group_shares','dinner_invitation_targets','dinner_blocks','dinner_abuse_reports','dinner_social_limits'] loop
    execute format('alter table public.%I enable row level security',n);
    execute format('revoke all on public.%I from public,anon,authenticated',n);
    execute format('grant all on public.%I to service_role',n);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and (p.proname like 'dinner_%' or p.proname in ('meal_social_action','meal_planner_action','meal_microsoft_action','meal_planner_before_social','meal_microsoft_before_social')) loop
    execute format('revoke all on function %s from public,anon,authenticated',f);
    execute format('grant execute on function %s to service_role',f);
  end loop;
end $$;
