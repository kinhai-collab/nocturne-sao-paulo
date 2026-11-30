-- Historical identity suggestions only: never read ballots, attendance or calendars.
create table public.dinner_connection_suggestions (
  connection_id uuid primary key references public.dinner_connections on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now()+interval '90 days'),
  dismissed_a_at timestamptz, dismissed_b_at timestamptz
);
create table public.dinner_suggestion_optouts (
  account text primary key, created_at timestamptz not null default now()
);

-- Legacy dinner owner/member rows can still contain a linked provider alias.
-- Admission checks must use the same canonical endpoints as suggestion generation.
create or replace function public.dinner_pair_blocked(a text,b text) returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from public.dinner_blocks where
    (blocker_account=public.dinner_social_actor(a) and blocked_account=public.dinner_social_actor(b))
    or (blocker_account=public.dinner_social_actor(b) and blocked_account=public.dinner_social_actor(a)))
$$;

-- Expired and dismissed suggestions retain their pending pair and bookkeeping.
-- Only explicit removal/blocking writes 'removed'; a new disclosed join is consent
-- independent of suggestions, including their expiry, dismissal and opt-out state.

-- Called only while holding dinner_social_lock. Check both quotas before using either.
-- A newly disclosed join is separate consent and supersedes historical dismissals.
create function public.dinner_suggestion_activate(ident uuid, disclosed boolean default false) returns boolean
language plpgsql set search_path='' as $$
declare c public.dinner_connections; s public.dinner_connection_suggestions;
begin
  select * into c from public.dinner_connections where id=ident;
  select * into s from public.dinner_connection_suggestions where connection_id=ident;
  if c.state is distinct from 'pending' or s.connection_id is null
    or public.dinner_pair_blocked(c.account_a,c.account_b) then return false; end if;
  if not disclosed and (s.expires_at<=now() or c.acknowledged_a_at is null or c.acknowledged_b_at is null
    or s.dismissed_a_at is not null or s.dismissed_b_at is not null
    or exists(select 1 from public.dinner_suggestion_optouts where account in(c.account_a,c.account_b))) then return false; end if;
  if exists(select 1 from public.dinner_social_limits where account in(c.account_a,c.account_b) and kind='connection'
    and bucket=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC' and used>=20) then return false; end if;
  perform public.dinner_social_quota(c.account_a,'connection',1,20);
  perform public.dinner_social_quota(c.account_b,'connection',1,20);
  update public.dinner_connections set state='active',acknowledged_a_at=coalesce(acknowledged_a_at,now()),
    acknowledged_b_at=coalesce(acknowledged_b_at,now()),updated_at=now() where id=ident;
  delete from public.dinner_connection_suggestions where connection_id=ident;
  return true;
end $$;

alter function public.meal_social_action(text,text,text,jsonb) rename to meal_social_before_suggestions;
create function public.meal_social_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c public.dinner_connections; r record; ident uuid;
begin
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if actor is null or btrim(actor)='' then return '{"error":"unavailable"}'; end if;
  if operation='suggestions-status' then
    return jsonb_build_object('optedOut',exists(select 1 from public.dinner_suggestion_optouts where account=actor));
  elsif operation='suggestions-opt-out' then
    insert into public.dinner_suggestion_optouts(account) values(actor) on conflict do nothing;
    -- Erase live suggestions, retaining expired/dismissed tombstones so opt-in
    -- cannot regenerate them. Neither is an explicit connection removal.
    update public.dinner_connection_suggestions s set expires_at=least(s.expires_at,now())
      from public.dinner_connections dc where dc.id=s.connection_id and dc.state='pending'
        and actor in(dc.account_a,dc.account_b) and (s.dismissed_a_at is not null or s.dismissed_b_at is not null);
    delete from public.dinner_connections dc using public.dinner_connection_suggestions s
      where dc.id=s.connection_id and dc.state='pending' and actor in(dc.account_a,dc.account_b)
        and s.expires_at>now() and s.dismissed_a_at is null and s.dismissed_b_at is null;
    return '{"ok":true}';
  elsif operation='suggestions-opt-in' then
    delete from public.dinner_suggestion_optouts where account=actor;
    return '{"ok":true}';
  elsif operation in('suggestion-confirm','suggestion-dismiss') then
    -- Unknown, foreign, expired and removed handles have the same neutral response.
    begin ident:=(payload->>'id')::uuid;
    exception when invalid_text_representation then return '{"ok":true}'; end;
    select dc.* into c from public.dinner_connections dc join public.dinner_connection_suggestions s on s.connection_id=dc.id
      where dc.id=ident and actor in(dc.account_a,dc.account_b) and dc.state='pending' and s.expires_at>now();
    if not found then return '{"ok":true}'; end if;
    if operation='suggestion-dismiss' then
      update public.dinner_connection_suggestions set
        dismissed_a_at=case when c.account_a=actor then coalesce(dismissed_a_at,now()) else dismissed_a_at end,
        dismissed_b_at=case when c.account_b=actor then coalesce(dismissed_b_at,now()) else dismissed_b_at end
        where connection_id=c.id;
    else
      if exists(select 1 from public.dinner_connection_suggestions where connection_id=c.id
        and (dismissed_a_at is not null or dismissed_b_at is not null))
        or exists(select 1 from public.dinner_suggestion_optouts where account in(c.account_a,c.account_b)) then return '{"ok":true}'; end if;
      update public.dinner_connections set
        acknowledged_a_at=case when account_a=actor then coalesce(acknowledged_a_at,now()) else acknowledged_a_at end,
        acknowledged_b_at=case when account_b=actor then coalesce(acknowledged_b_at,now()) else acknowledged_b_at end
        where id=c.id;
      perform public.dinner_suggestion_activate(c.id);
    end if;
    return '{"ok":true}';
  elsif operation='suggestions-list' then
    if exists(select 1 from public.dinner_suggestion_optouts where account=actor) then return '[]'; end if;
    -- Only persisted owner/member identities establish a pair. Canonicalize before
    -- caller scoping, self exclusion and deduplication. No dinner times are read.
    for r in
      with history as (
        select public.dinner_social_actor(p.owner) host, public.dinner_social_actor(m.account) guest,
          left(coalesce(nullif(btrim(p.details->>'hostName'),''),'Your host'),100) host_name,
          left(coalesce(nullif(btrim(m.display_name),''),'Dinner guest'),100) guest_name
        from public.meal_plans p join public.meal_plan_members m on m.meal_id=p.id
        where coalesce(p.details->>'cancelled','false')<>'true'
          and (public.dinner_social_actor(p.owner)=actor or public.dinner_social_actor(m.account)=actor)
      ), pairs as (
        select distinct on(least(host,guest),greatest(host,guest)) least(host,guest) a,greatest(host,guest) b,
          case when host<guest then host_name else guest_name end na,
          case when host<guest then guest_name else host_name end nb
        from history where host<>guest and nullif(btrim(host),'') is not null and nullif(btrim(guest),'') is not null
        order by least(host,guest),greatest(host,guest),host_name,guest_name
      ) select * from pairs where
        not exists(select 1 from public.dinner_connections where account_a=a and account_b=b)
        and not public.dinner_pair_blocked(a,b)
        and not exists(select 1 from public.dinner_suggestion_optouts where account in(a,b))
        order by a,b limit 50
    loop
      insert into public.dinner_connections(account_a,account_b,name_a,name_b,state) values(r.a,r.b,r.na,r.nb,'pending')
        on conflict(account_a,account_b) do nothing returning id into ident;
      if ident is not null then insert into public.dinner_connection_suggestions(connection_id) values(ident); end if;
    end loop;
  end if;
  if operation in('suggestions-list','connections-list') then
    for ident in select dc.id from public.dinner_connections dc join public.dinner_connection_suggestions s on s.connection_id=dc.id
      where actor in(dc.account_a,dc.account_b) and dc.state='pending' and dc.acknowledged_a_at is not null
        and dc.acknowledged_b_at is not null and s.dismissed_a_at is null and s.dismissed_b_at is null
        and s.expires_at>now() and not public.dinner_pair_blocked(dc.account_a,dc.account_b)
        and not exists(select 1 from public.dinner_suggestion_optouts where account in(dc.account_a,dc.account_b))
        order by dc.id limit 200
    loop perform public.dinner_suggestion_activate(ident); end loop;
  end if;
  if operation='suggestions-list' then
    return coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id) from (
      select dc.id,case when dc.account_a=actor then dc.name_b else dc.name_a end name
      from public.dinner_connections dc join public.dinner_connection_suggestions s on s.connection_id=dc.id
      where actor in(dc.account_a,dc.account_b) and dc.state='pending' and s.expires_at>now()
        and case when dc.account_a=actor then s.dismissed_a_at is null and dc.acknowledged_a_at is null
          else s.dismissed_b_at is null and dc.acknowledged_b_at is null end
        and not public.dinner_pair_blocked(dc.account_a,dc.account_b)
        and not exists(select 1 from public.dinner_suggestion_optouts where account in(dc.account_a,dc.account_b))
      order by name,dc.id limit 200) visible),'[]');
  end if;
  return public.meal_social_before_suggestions(actor,actor_name,operation,payload);
end $$;

-- Keep pending historical names stable: opening any social screen must not reveal activity.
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


-- Preserve all prior join validation and membership behavior. The outer wrapper
-- performs canonical connection writes after a successful disclosed join.
alter function public.meal_planner_action(text,text,text,jsonb) rename to meal_planner_before_suggestions;
create function public.meal_planner_action(actor text, actor_name text, operation text, payload jsonb)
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
    if actor<>host and public.dinner_social_open(p.details) and not public.dinner_pair_blocked(actor,host) then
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

-- AFTER triggers run alphabetically. Move bookkeeping BEFORE dinner_social_rekey
-- merges/deletes connection rows, preserving the strictest dismissal and expiry.
create function public.dinner_connection_suggestions_rekey() returns trigger
language plpgsql security definer set search_path='' as $$
declare old_account text:='microsoft:'||new.microsoft_sub; new_account text:=new.google_sub;
  r record; dest uuid; a text; b text; da timestamptz; db timestamptz;
begin
  perform public.dinner_social_lock();
  insert into public.dinner_suggestion_optouts(account,created_at)
    select new_account,created_at from public.dinner_suggestion_optouts where account=old_account
    on conflict(account) do update set created_at=least(dinner_suggestion_optouts.created_at,excluded.created_at);
  delete from public.dinner_suggestion_optouts where account=old_account;
  for r in select c.*,s.created_at suggestion_created,s.expires_at,s.dismissed_a_at,s.dismissed_b_at
    from public.dinner_connections c join public.dinner_connection_suggestions s on s.connection_id=c.id
    where old_account in(c.account_a,c.account_b) order by c.id
  loop
    a:=case when r.account_a=old_account then new_account else r.account_a end;
    b:=case when r.account_b=old_account then new_account else r.account_b end;
    if a=b then continue; end if;
    da:=case when a<b then r.dismissed_a_at else r.dismissed_b_at end;
    db:=case when a<b then r.dismissed_b_at else r.dismissed_a_at end;
    select id into dest from public.dinner_connections where account_a=least(a,b) and account_b=greatest(a,b);
    if dest is not null then
      insert into public.dinner_connection_suggestions as s(connection_id,created_at,expires_at,dismissed_a_at,dismissed_b_at)
        values(dest,r.suggestion_created,r.expires_at,da,db)
        on conflict(connection_id) do update set created_at=least(s.created_at,excluded.created_at),
          expires_at=least(s.expires_at,excluded.expires_at),dismissed_a_at=coalesce(s.dismissed_a_at,excluded.dismissed_a_at),
          dismissed_b_at=coalesce(s.dismissed_b_at,excluded.dismissed_b_at);
      delete from public.dinner_connection_suggestions where connection_id=r.id;
    else
      update public.dinner_connection_suggestions set dismissed_a_at=da,dismissed_b_at=db where connection_id=r.id;
    end if;
  end loop;
  -- Opt-out wins even from the other alias. Preserve expired/dismissed pairs as
  -- pending tombstones, just as suggestions-opt-out does before account linking.
  update public.dinner_connection_suggestions s set expires_at=least(s.expires_at,now())
    from public.dinner_connections c where c.id=s.connection_id and c.state='pending'
      and (s.dismissed_a_at is not null or s.dismissed_b_at is not null)
      and exists(select 1 from public.dinner_suggestion_optouts o where o.account in(
        case when c.account_a=old_account then new_account else c.account_a end,
        case when c.account_b=old_account then new_account else c.account_b end));
  delete from public.dinner_connections c using public.dinner_connection_suggestions s
    where c.id=s.connection_id and c.state='pending'
      and s.expires_at>now() and s.dismissed_a_at is null and s.dismissed_b_at is null and
      exists(select 1 from public.dinner_suggestion_optouts o where o.account in(
        case when c.account_a=old_account then new_account else c.account_a end,
        case when c.account_b=old_account then new_account else c.account_b end));
  return new;
end $$;
create trigger dinner_connection_suggestions_rekey after insert on public.meal_microsoft_links
  for each row execute function public.dinner_connection_suggestions_rekey();

do $$
declare n text; f regprocedure;
begin
  foreach n in array array['dinner_connection_suggestions','dinner_suggestion_optouts'] loop
    execute format('alter table public.%I enable row level security',n);
    execute format('revoke all on public.%I from public,anon,authenticated',n);
    execute format('grant all on public.%I to service_role',n);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and (p.proname like 'dinner_suggestion%' or p.proname='dinner_connection_suggestions_rekey'
      or p.proname in('meal_social_action','meal_social_before_suggestions','meal_planner_action','meal_planner_before_suggestions')) loop
    execute format('revoke all on function %s from public,anon,authenticated',f);
    execute format('grant execute on function %s to service_role',f);
  end loop;
end $$;
