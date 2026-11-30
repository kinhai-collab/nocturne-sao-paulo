-- Synthetic canonical identities deliberately recognizable in privacy assertions.
do $$
declare
  h text:='social-host-private'; a text:='social-a-private'; b text:='social-b-private';
  d jsonb:='{"title":"Dinner","hostName":"Host","duration":90,"times":["2099-12-25T19:00:00.000Z"],"restaurants":["Cafe"],"restaurant":"","selectedTime":"","guests":[],"attending":[]}';
  meal uuid; inv uuid; other uuid; ca uuid; cb uuid; g uuid; g2 uuid; tmp uuid;
  r jsonb; before_list jsonb; handles jsonb; unavailable jsonb; i integer; n integer; v integer;
begin
  r:=public.meal_planner_action(h,'Host','create',jsonb_build_object('details',d)); meal:=(r->>'id')::uuid;
  select invite into inv from public.meal_plans where id=meal;
  unavailable:=public.meal_planner_action('unknown-join','Unknown','join',jsonb_build_object('invite',gen_random_uuid(),'connect',1));
  if unavailable<>'{"error":"This invite is unavailable."}'::jsonb then raise exception 'Unknown invitation contract'; end if;
  r:=public.meal_planner_action(h,'Host','join',jsonb_build_object('invite',inv,'connect',1));
  if r->'connected'<>'false'::jsonb or exists(select 1 from public.dinner_connections) then raise exception 'Self join connected'; end if;
  r:=public.meal_planner_action(a,'Ana','join',jsonb_build_object('invite',inv));
  if r->'connected'<>'false'::jsonb or exists(select 1 from public.dinner_connections) then raise exception 'Legacy join connected'; end if;
  for i in 1..2 loop
    r:=public.meal_planner_action(a,'Ana','join',jsonb_build_object('invite',inv,'connect',1));
    if r->'connected'<>'true'::jsonb then raise exception 'Consented join not connected: %',r; end if;
  end loop;
  if (select count(*) from public.dinner_connections)<>1 or (select count(*) from public.dinner_connection_events)<>1 then raise exception 'Join idempotence'; end if;
  select id into ca from public.dinner_connections where account_a=least(h,a) and account_b=greatest(h,a);
  perform public.meal_planner_action(b,'Ben','join',jsonb_build_object('invite',inv,'connect',1));
  select id into cb from public.dinner_connections where account_a=least(h,b) and account_b=greatest(h,b);
  if (select count(*) from public.dinner_connections)<>2 then raise exception 'Guest to guest edge'; end if;
  update public.meal_plans set details=details||'{"cancelled":true}' where id=meal;
  r:=public.meal_planner_action('cancelled-join','Guest','join',jsonb_build_object('invite',inv,'connect',1));
  if r ? 'error' or r->'connected'<>'false'::jsonb or (r->>'id')::uuid<>meal or
    not exists(select 1 from public.meal_plan_members where meal_id=meal and account='cancelled-join') or
    (select count(*) from public.dinner_connections)<>2 then raise exception 'Cancelled join %',r; end if;
  update public.meal_plans set details=d where id=meal;
  r:=public.meal_social_action(a,'Ana','connections-list','{}');
  if jsonb_array_length(r)<>1 or r->0->>'name'<>'Host' or r::text like '%'||h||'%' then raise exception 'Own active connections only: %',r; end if;

  r:=public.meal_social_action(h,'Host','group-create','{"title":"Secret group"}'); g:=(r->>'id')::uuid;
  r:=public.meal_social_action(h,'Host','group-set-members',jsonb_build_object('id',g,'version',1,'members',jsonb_build_array(ca,cb)));
  if r ? 'error' then raise exception 'Valid members %',r; end if;
  r:=public.meal_social_action(h,'Host','group-rename',jsonb_build_object('id',g,'version',1,'title','New'));
  if r<>'{"error":"stale"}'::jsonb then raise exception 'Stale version'; end if;
  r:=public.meal_social_action(a,'Ana','group-delete',jsonb_build_object('id',g));
  if r<>'{"error":"unavailable"}'::jsonb or public.meal_social_action(a,'Ana','groups-list','{}')<>'[]' then raise exception 'Group ownership'; end if;
  handles:=jsonb_build_array(ca,cb);
  -- Create enough selectable pairs to exercise exactly 11 and over-cap 12 in SQL.
  for i in 1..10 loop
    insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
      values(least(h,'extra-'||i),greatest(h,'extra-'||i),'Extra','Host','active') returning id into tmp;
    handles:=handles||jsonb_build_array(tmp);
  end loop;
  r:=public.meal_social_action(h,'Host','group-set-members',jsonb_build_object('id',g,'version',2,'members',handles));
  if r<>'{"error":"selection_unavailable"}'::jsonb then raise exception '12 member cap'; end if;
  r:=public.meal_social_action(h,'Host','group-set-members',jsonb_build_object('id',g,'version',2,'members',handles-11));
  if r ? 'error' then raise exception '11 members must work %',r; end if;
  r:=public.meal_social_action(h,'Host','group-set-members',jsonb_build_object('id',g,'version',3,'members',jsonb_build_array(gen_random_uuid())));
  if r<>'{"error":"selection_unavailable"}'::jsonb then raise exception 'Nonconnection generic'; end if;
  r:=public.meal_social_action(h,'Host','group-create','{"title":"Other secret"}'); g2:=(r->>'id')::uuid;
  perform public.meal_social_action(h,'Host','group-set-members',jsonb_build_object('id',g2,'version',1,'members',jsonb_build_array(ca)));
  r:=public.meal_social_action(a,'Ana','stop-inclusion',jsonb_build_object('id',ca));
  if r<>'{"ok":true}'::jsonb or exists(select 1 from public.saved_group_members where member_account=a) then raise exception 'Stop all inclusion'; end if;
  if public.meal_social_action(a,'Ana','stop-inclusion',jsonb_build_object('id',ca))<>r then raise exception 'Stop reveals lists'; end if;
  select version into v from public.saved_groups where id=g;
  r:=public.meal_social_action(h,'Host','group-set-members',jsonb_build_object('id',g,'version',v,'members',jsonb_build_array(ca)));
  if r<>'{"error":"selection_unavailable"}'::jsonb then raise exception 'Excluded generic'; end if;
  -- Exclusions do not prevent direct targeting. Overlapping groups deduplicate.
  r:=public.meal_planner_action(h,'Host','create',jsonb_build_object('details',d,'targets',jsonb_build_array(ca)));
  other:=(r->>'id')::uuid;
  if other is null then raise exception 'Direct target excluded person %',r; end if;
  r:=public.meal_social_action(a,'Ana','invitations-list','{}');
  if jsonb_array_length(r)<>1 or (select array_agg(key order by key) from jsonb_object_keys(r->0) key)<>array['hostName','invite','title'] then raise exception 'Invitation projection %',r; end if;
  update public.dinner_invitation_targets set expires_at=now()-interval '1 minute' where meal_id=other;
  if public.meal_social_action(a,'Ana','invitations-list','{}')<>'[]' then raise exception 'Expired invitation'; end if;
  update public.dinner_invitation_targets set expires_at=null where meal_id=other;
  update public.meal_plans set details=details||'{"cancelled":true}' where id=other;
  if public.meal_social_action(a,'Ana','invitations-list','{}')<>'[]' then raise exception 'Cancelled invitation'; end if;
  update public.meal_plans set details=d where id=other;
  update public.dinner_invitation_targets set expires_at=null where meal_id=other;
  r:=public.meal_social_action(a,'Ana','targets-list',jsonb_build_object('mealId',other));
  if r<>'{"error":"unavailable"}'::jsonb then raise exception 'Targets host only'; end if;
  r:=public.meal_social_action(h,'Host','targets-list',jsonb_build_object('mealId',other));
  if r->0->>'state'<>'invited' then raise exception 'Target invited'; end if;
  select invite into inv from public.meal_plans where id=other;
  perform public.meal_planner_action(a,'Ana','join',jsonb_build_object('invite',inv));
  if public.meal_social_action(a,'Ana','invitations-list','{}')<>'[]' or (public.meal_social_action(h,'Host','targets-list',jsonb_build_object('mealId',other)))->0->>'state'<>'joined' then raise exception 'Target join state'; end if;
  update public.meal_plans set details=details||'{"selectedTime":"2000-01-01T00:00:00.000Z"}' where id=other;
  delete from public.meal_plan_members where meal_id=other and account=a;
  if public.meal_social_action(a,'Ana','invitations-list','{}')<>'[]' then raise exception 'Past invitation'; end if;
  update public.meal_plans set details=d where id=other;
  perform public.meal_social_action(a,'Ana','allow-inclusion',jsonb_build_object('id',ca));
  select version into v from public.saved_groups where id=g2;
  perform public.meal_social_action(h,'Host','group-set-members',jsonb_build_object('id',g2,'version',v,'members',jsonb_build_array(ca)));
  before_list:=public.meal_planner_action(h,'Host','list','{}');
  perform public.meal_social_action(h,'Host','connection-remove',jsonb_build_object('id',ca));
  if public.meal_planner_action(h,'Host','list','{}')<>before_list then raise exception 'Social writes enriched meal list'; end if;
  r:=public.meal_planner_action(a,'Ana','join',jsonb_build_object('invite',inv,'connect',1));
  if r->'connected'<>'false'::jsonb or (select state from public.dinner_connections where id=ca)<>'removed' then raise exception 'Removed resurrected'; end if;
  if exists(select 1 from public.saved_group_members where member_account=a) then raise exception 'Remove group cleanup'; end if;
  -- Block removes saved-group membership and targets, while existing dinner members can rejoin.
  perform public.meal_social_action(h,'Host','targets-set',jsonb_build_object('mealId',other,'targets',jsonb_build_array(cb)));
  perform public.meal_social_action(b,'Ben','block',jsonb_build_object('id',cb));
  if exists(select 1 from public.saved_group_members where member_account=b) or
     exists(select 1 from public.dinner_invitation_targets where host_account=h and target_account=b) then raise exception 'Block cleanup'; end if;
  select invite into inv from public.meal_plans where id=meal;
  r:=public.meal_planner_action(b,'Ben','join',jsonb_build_object('invite',inv,'connect',1));
  if r ? 'error' or r->'connected'<>'false'::jsonb or
    (select state from public.dinner_connections where id=cb)<>'removed' or
    (select count(*) from public.meal_plan_members where meal_id=meal and account=b)<>1 then raise exception 'Block retroactively prevented member join %',r; end if;
  select invite into inv from public.meal_plans where id=other;
  r:=public.meal_planner_action(b,'Ben','join',jsonb_build_object('invite',inv,'connect',1));
  if r<>unavailable then raise exception 'Blocked join distinguishes unknown invite %',r; end if;
  select version into v from public.saved_groups where id=g;
  if public.meal_social_action(h,'Host','group-set-members',jsonb_build_object('id',g,'version',v,'members',jsonb_build_array(cb)))<>'{"error":"selection_unavailable"}' then raise exception 'Blocked member generic'; end if;
  if public.meal_social_action(h,'Host','blocks-list','{}')<>'[]' or jsonb_array_length(public.meal_social_action(b,'Ben','blocks-list','{}'))<>1 then raise exception 'Reverse block disclosure'; end if;
  perform public.meal_social_action(b,'Ben','unblock',jsonb_build_object('id',cb));
  if (select state from public.dinner_connections where id=cb)<>'removed' then raise exception 'Unblock resurrects'; end if;
  -- Third-party co-targeting uses active host edges, independently of pair edge state.
  update public.dinner_connections set state='active' where id in (ca,cb);
  insert into public.dinner_blocks values(a,b,now());
  select count(*) into n from public.meal_plans;
  r:=public.meal_planner_action(h,'Host','create',jsonb_build_object('details',d,'targets',jsonb_build_array(ca,cb)));
  if r<>'{"error":"selection_unavailable"}' or (select count(*) from public.meal_plans)<>n then raise exception 'Co-target create not atomic %',r; end if;
  r:=public.meal_social_action(h,'Host','targets-set',jsonb_build_object('mealId',meal,'targets',jsonb_build_array(ca)));
  if r<>'{"error":"selection_unavailable"}' then raise exception 'Target vs participant block'; end if;
  -- Joiner blocked by a third-party target, and by an existing participant.
  select invite into inv from public.meal_plans where id=meal;
  r:=public.meal_planner_action(a,'Ana','join',jsonb_build_object('invite',inv));
  if r ? 'error' then raise exception 'Participant block retroactively prevented member join %',r; end if;
  delete from public.meal_plan_members where meal_id=meal and account=a;
  r:=public.meal_planner_action(a,'Ana','join',jsonb_build_object('invite',inv));
  if r<>unavailable then raise exception 'Third party participant join block'; end if;
  delete from public.dinner_blocks where blocker_account=a and blocked_account=b;
  perform public.meal_social_action(h,'Host','targets-set',jsonb_build_object('mealId',other,'targets',jsonb_build_array(cb)));
  insert into public.dinner_blocks values(a,b,now());
  select invite into inv from public.meal_plans where id=other;
  r:=public.meal_planner_action(a,'Ana','join',jsonb_build_object('invite',inv));
  if r ? 'error' then raise exception 'Target block retroactively prevented member join %',r; end if;
  delete from public.meal_plan_members where meal_id=other and account=a;
  if public.meal_planner_action(a,'Ana','join',jsonb_build_object('invite',inv))<>unavailable then raise exception 'Third party target join block'; end if;

  for i in 1..10 loop
    r:=public.meal_social_action(a,'Ana','report',jsonb_build_object('id',ca,'reason','spam','text','Synthetic abuse evidence'));
    if not(r ? 'receipt') or (select count(*) from jsonb_object_keys(r))<>2 then raise exception 'Report receipt'; end if;
  end loop;
  if public.meal_social_action(a,'Ana','report',jsonb_build_object('id',ca,'reason','spam'))<>'{"error":"unavailable"}' then raise exception 'Report limit'; end if;
  if public.meal_social_action(h,'Host','reports-list','{}')<>'{"error":"unavailable"}' then raise exception 'Reports exposed'; end if;
  -- Every social read and command response must hide canonical identity strings.
  foreach r in array array[
    public.meal_social_action(h,'Host','connections-list','{}'), public.meal_social_action(h,'Host','groups-list','{}'),
    public.meal_social_action(h,'Host','invitations-list','{}'), public.meal_social_action(h,'Host','blocks-list','{}'),
    public.meal_social_action(h,'Host','targets-list',jsonb_build_object('mealId',other))] loop
    if r::text like '%'||a||'%' or r::text like '%'||b||'%' or r::text like '%'||h||'%' then raise exception 'Identity leaked %',r; end if;
  end loop;
  -- Join and target addition quotas (retries consume attempts, not new pairs).
  for i in 1..10 loop perform public.meal_planner_action('attempt-limit','X','join',jsonb_build_object('invite',gen_random_uuid())); end loop;
  if public.meal_planner_action('attempt-limit','X','join',jsonb_build_object('invite',inv))<>unavailable then raise exception 'Join attempt limit'; end if;
  insert into public.dinner_social_limits values('connection-limit','connection',date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC',20);
  r:=public.meal_planner_action('connection-limit','X','join',jsonb_build_object('invite',inv,'connect',1));
  if r ? 'error' or r->'connected'<>'false'::jsonb or exists(select 1 from public.dinner_connections where 'connection-limit' in(account_a,account_b)) then raise exception 'Connection quota must preserve join'; end if;
  update public.dinner_social_limits set used=50 where account=h and kind='target';
  select count(*) into n from public.meal_plans;
  r:=public.meal_planner_action(h,'Host','create',jsonb_build_object('details',d,'targets',jsonb_build_array(ca)));
  if r<>'{"error":"selection_unavailable"}' or (select count(*) from public.meal_plans)<>n then raise exception 'Target quota atomic'; end if;
  -- Group quota, reserved table, RLS and browser privilege boundaries.
  for i in 1..50 loop perform public.meal_social_action('group-limit','X','group-create','{"title":"Group"}'); end loop;
  if public.meal_social_action('group-limit','X','group-create','{"title":"Overflow"}')<>'{"error":"unavailable"}' then raise exception 'Group quota'; end if;
  if exists(select 1 from public.saved_group_shares) then raise exception 'Reserved shares used'; end if;
  for r in select to_jsonb(c) from pg_class c join pg_namespace ns on ns.oid=c.relnamespace
    where ns.nspname='public' and (c.relname like 'dinner_%' or c.relname like 'saved_group%') and c.relkind='r' loop
    if not (r->>'relrowsecurity')::boolean or has_table_privilege('authenticated','public.'||(r->>'relname'),'SELECT') then raise exception 'Browser table access %',r; end if;
  end loop;
  if has_function_privilege('anon','public.meal_social_action(text,text,text,jsonb)','EXECUTE') then raise exception 'Browser RPC access'; end if;
end $$;

do $$
declare h text:='zz-link-host'; old_account text:='microsoft:social-ms2'; new_account text:='00-link-google';
  old_id uuid; new_id uuid; reordered uuid; group_id uuid; meal uuid; created uuid; r jsonb; n integer;
  d jsonb:='{"title":"Group dinner","hostName":"Host","duration":90}';
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state,acknowledged_a_at,acknowledged_b_at)
    values(old_account,h,'MS','Host','active',now(),now()) returning id into old_id;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values(new_account,h,'Google','Host','active') returning id into new_id;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('aa-link-peer',old_account,'Peer','MS','active') returning id into reordered;
  insert into public.saved_groups(owner_account,title) values(h,'Private alias list') returning id into group_id;
  insert into public.saved_group_members(saved_group_id,member_account,connection_id,required_default)
    values(group_id,old_account,old_id,true),(group_id,new_account,new_id,false);
  insert into public.meal_plans(owner,details) values(h,d) returning id into meal;
  insert into public.dinner_invitation_targets(meal_id,target_account,host_account,connection_id,state)
    values(meal,old_account,h,old_id,'joined'),(meal,new_account,h,new_id,'invited');
  insert into public.dinner_connection_events(connection_id,source_meal,kind) values(old_id,meal,'join'),(new_id,meal,'join');
  insert into public.dinner_social_limits values(old_account,'target',date_trunc('day',now()),30),(new_account,'target',date_trunc('day',now()),30);
  r:=public.meal_microsoft_action('social-ms2','MS','link','{}',new_account);
  if r<>'{"linked":true}' then raise exception 'Active alias link'; end if;
  if (select count(*) from public.saved_group_members where saved_group_id=group_id)<>1 or
    not exists(select 1 from public.saved_group_members where saved_group_id=group_id and member_account=new_account and connection_id=new_id and required_default) then raise exception 'Member alias dedup'; end if;
  if (select count(*) from public.dinner_invitation_targets where meal_id=meal)<>1 or
    not exists(select 1 from public.dinner_invitation_targets where meal_id=meal and target_account=new_account and connection_id=new_id and state='joined') then raise exception 'Target alias dedup'; end if;
  if (select count(*) from public.dinner_connection_events where connection_id=new_id and source_meal=meal)<>1 then raise exception 'Event alias dedup'; end if;
  if not exists(select 1 from public.dinner_connections where id=reordered and account_a=new_account and account_b='aa-link-peer' and name_a='MS' and name_b='Peer') then raise exception 'Reordered alias names'; end if;
  r:=public.meal_social_action(h,'Host','group-rename',jsonb_build_object('id',group_id,'version',1,'title','Stale alias'));
  if r<>'{"error":"stale"}' then raise exception 'Alias must invalidate group version'; end if;
  -- Resolving just before the link committed cannot leave fresh old-identity social rows.
  r:=public.meal_social_action(old_account,'MS','group-create','{"title":"After link"}');
  if not exists(select 1 from public.saved_groups where id=(r->>'id')::uuid and owner_account=new_account) then raise exception 'Stale edge canonical identity'; end if;
  r:=public.meal_planner_action(old_account,'MS','create',jsonb_build_object('details',d));
  if r ? 'error' or not exists(select 1 from public.meal_plans where id=(r->>'id')::uuid and owner=new_account) then raise exception 'Target quota must allow untargeted dinner after merge'; end if;
  -- Group expansion and direct handles deduplicate without connecting or joining targets.
  select count(*) into n from public.dinner_connections;
  r:=public.meal_planner_action(h,'Host','create',jsonb_build_object('details',d,'targets',jsonb_build_array(new_id),'groups',jsonb_build_array(group_id)));
  created:=(r->>'id')::uuid;
  if created is null or (select count(*) from public.dinner_invitation_targets where meal_id=created)<>1 or
    exists(select 1 from public.meal_plan_members where meal_id=created) or (select count(*) from public.dinner_connections)<>n then raise exception 'Group expansion grants extra access %',r; end if;
  if (select details from public.meal_plans where id=created) ?| array['targets','groups','members'] then raise exception 'Social records in details'; end if;
  select count(*) into n from public.meal_plans;
  r:=public.meal_planner_action('stranger','Stranger','create',jsonb_build_object('details',d,'groups',jsonb_build_array(group_id)));
  if r<>'{"error":"selection_unavailable"}' or (select count(*) from public.meal_plans)<>n then raise exception 'Foreign group create atomic'; end if;
end $$;

-- Closed dinners preserve legacy joins even across blocks, without social side effects.
do $$
declare meal uuid; inv uuid; conn uuid; r jsonb; closed jsonb;
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('closed-guest','closed-host','Guest','Host','active') returning id into conn;
  insert into public.dinner_blocks values('closed-host','closed-guest',now()),('closed-host','closed-new',now());
  foreach closed in array array['{"cancelled":true}'::jsonb,'{"selectedTime":"2000-01-01T00:00:00Z","duration":90}'::jsonb] loop
    insert into public.meal_plans(owner,details) values('closed-host',closed) returning id,invite into meal,inv;
    insert into public.dinner_invitation_targets(meal_id,target_account,host_account,connection_id)
      values(meal,'closed-guest','closed-host',conn);
    r:=public.meal_planner_action('closed-new','New','join',jsonb_build_object('invite',inv,'connect',1));
    if r ? 'error' or r->'connected' is distinct from 'false'::jsonb or (r->>'id')::uuid is distinct from meal or
      not exists(select 1 from public.meal_plan_members where meal_id=meal and account='closed-new') or
      exists(select 1 from public.dinner_connections where 'closed-new' in(account_a,account_b)) then raise exception 'Closed new join %',r; end if;
    r:=public.meal_planner_action('closed-guest','Changed name','join',jsonb_build_object('invite',inv,'connect',1));
    if r ? 'error' or r->'connected' is distinct from 'false'::jsonb or
      not exists(select 1 from public.meal_plan_members where meal_id=meal and account='closed-guest') or
      (select state from public.dinner_invitation_targets where meal_id=meal)<>'invited' or
      exists(select 1 from public.dinner_connection_events where source_meal=meal) or
      (select name_a from public.dinner_connections where id=conn)<>'Guest' then raise exception 'Closed target join %',r; end if;
  end loop;
end $$;

-- Existing members skip admission blocks, but cannot create a blocked host edge.
do $$
declare meal uuid; inv uuid; r jsonb;
begin
  insert into public.meal_plans(owner,details) values('retry-host','{}') returning id,invite into meal,inv;
  insert into public.meal_plan_members(meal_id,account,display_name) values(meal,'retry-guest','Old name');
  insert into public.dinner_blocks values('retry-host','retry-guest',now());
  r:=public.meal_planner_action('retry-guest','New name','join',jsonb_build_object('invite',inv,'connect',1));
  if r ? 'error' or r->'connected' is distinct from 'false'::jsonb or
    (select display_name from public.meal_plan_members where meal_id=meal and account='retry-guest')<>'New name' or
    exists(select 1 from public.dinner_connections where 'retry-guest' in(account_a,account_b)) then raise exception 'Blocked member created connection %',r; end if;
end $$;

-- Malformed legacy JSON must not poison pruning, social commands, joins or triggers.
do $$
declare meal uuid; inv uuid; r jsonb; malformed jsonb;
begin
  foreach malformed in array array[
    '{"selectedTime":"not-a-time","duration":"not-a-duration"}'::jsonb,
    '{"selectedTime":{},"duration":[]}'::jsonb,
    '{"selectedTime":"999999-01-01","duration":"9999999999999999999999"}'::jsonb] loop
    if public.dinner_social_open(malformed) is distinct from true then raise exception 'Bad selectedTime must mean no selected time'; end if;
  end loop;
  if public.dinner_social_open(jsonb_build_object('selectedTime',now()-interval '60 minutes','duration','bad')) is distinct from true or
    public.dinner_social_open(jsonb_build_object('selectedTime',now()-interval '120 minutes','duration',jsonb_build_object('bad',true))) is distinct from false or
    public.dinner_social_open('{"selectedTime":"294276-12-31T23:00:00Z","duration":2147483647}') is distinct from true or
    public.dinner_social_open('{"cancelled":true,"selectedTime":"bad","duration":"bad"}') is distinct from false then raise exception 'Safe legacy closure fallback'; end if;
  insert into public.meal_plans(owner,details) values('malformed-host',malformed) returning id,invite into meal,inv;
  r:=public.meal_social_action('malformed-host','Host','connections-list','{}');
  if r is distinct from '[]'::jsonb then raise exception 'Malformed details broke social read %',r; end if;
  r:=public.meal_social_action('malformed-host','Host','group-create','{"title":"Legacy safe"}');
  if not(r ? 'id') then raise exception 'Malformed details broke social write %',r; end if;
  update public.meal_plans set details='{"selectedTime":"bad","duration":"bad"}' where id=meal;
  r:=public.meal_planner_action('malformed-guest','Guest','join',jsonb_build_object('invite',inv,'connect',1));
  if r ? 'error' or r->'connected' is distinct from 'true'::jsonb then raise exception 'Malformed details broke join %',r; end if;
end $$;

-- Display-name ordering, with deterministic IDs when names match, for both endpoints.
do $$
declare meal uuid; g uuid; r jsonb;
  expected jsonb:='[{"id":"10000000-0000-4000-8000-000000000003","name":"Ana"},{"id":"10000000-0000-4000-8000-000000000001","name":"Zoe"},{"id":"10000000-0000-4000-8000-000000000002","name":"Zoe"}]';
begin
  insert into public.dinner_connections(id,account_a,account_b,name_a,name_b,state) values
    ('10000000-0000-4000-8000-000000000001','order-host','order-peer-1','Host','Zoe','active'),
    ('10000000-0000-4000-8000-000000000002','order-host','order-peer-2','Host','Zoe','active'),
    ('10000000-0000-4000-8000-000000000003','order-guest','order-host','Ana','Host','active');
  r:=public.meal_social_action('order-host','Host','group-create','{"title":"Ordered"}'); g:=(r->>'id')::uuid;
  perform public.meal_social_action('order-host','Host','group-set-members',jsonb_build_object('id',g,'version',1,'members',
    (select jsonb_agg(value->'id') from jsonb_array_elements(expected))));
  r:=public.meal_social_action('order-host','Host','groups-list','{}');
  if r->0->'members' is distinct from expected then raise exception 'Group member display-name order %',r; end if;
  insert into public.meal_plans(owner,details) values('order-host','{}') returning id into meal;
  insert into public.dinner_invitation_targets(meal_id,target_account,host_account,connection_id)
    select meal,case when account_a='order-host' then account_b else account_a end,'order-host',id
      from public.dinner_connections where 'order-host' in(account_a,account_b);
  r:=public.meal_social_action('order-host','Host','targets-list',jsonb_build_object('mealId',meal));
  if (select jsonb_agg(value-'state' order by ordinality) from jsonb_array_elements(r) with ordinality) is distinct from expected then raise exception 'Target display-name order %',r; end if;
end $$;

-- Exercise the actual connection-creation boundary for both endpoints.
do $$
declare meal uuid; inv uuid; r jsonb; i integer;
begin
  insert into public.meal_plans(owner,details) values('limit-host','{"title":"Limit dinner","hostName":"Host"}') returning id,invite into meal,inv;
  for i in 1..21 loop
    r:=public.meal_planner_action('limit-guest-'||i,'Guest','join',jsonb_build_object('invite',inv,'connect',1));
    if r ? 'error' or (r->>'connected')::boolean<>(i<=20) then raise exception 'New-pair endpoint quota %: %',i,r; end if;
  end loop;
  if (select count(*) from public.dinner_connections where 'limit-host' in(account_a,account_b))<>20 or
    (select count(*) from public.meal_plan_members where meal_id=meal)<>21 then raise exception 'Connection cap must not cap joins'; end if;
  perform public.meal_planner_action('limit-guest-1','Guest','join',jsonb_build_object('invite',inv,'connect',1));
  if (select used from public.dinner_social_limits where account='limit-host' and kind='connection')<>20 then raise exception 'Repeated pair consumes quota'; end if;
  insert into public.meal_plans(owner,details) values('other-limit-host','{"title":"Other dinner","hostName":"Host"}') returning id,invite into meal,inv;
  update public.dinner_social_limits set used=20 where account='limit-guest-1' and kind='connection';
  r:=public.meal_planner_action('limit-guest-1','Guest','join',jsonb_build_object('invite',inv,'connect',1));
  if r ? 'error' or r->'connected'<>'false'::jsonb then raise exception 'Guest endpoint quota'; end if;
end $$;

-- Alias collisions: preserve removed state, block direction, references and quota.
do $$
declare old_id uuid; new_id uuid; meal uuid; g uuid; inv uuid; r jsonb;
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('microsoft:social-ms','zz-peer','MS','Peer','active') returning id into old_id;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('social-google','zz-peer','Google','Peer','removed') returning id into new_id;
  insert into public.saved_groups(owner_account,title) values('microsoft:social-ms','Alias group') returning id into g;
  insert into public.saved_group_members values(g,'zz-peer',old_id,true,null,null);
  insert into public.dinner_blocks values('zz-peer','microsoft:social-ms',now());
  insert into public.saved_group_exclusions(owner_account,member_account) values('microsoft:social-ms','zz-peer');
  insert into public.meal_plans(owner,details) values('microsoft:social-ms','{"title":"Alias dinner","hostName":"MS","duration":90}') returning id,invite into meal,inv;
  insert into public.dinner_invitation_targets(meal_id,target_account,host_account,connection_id) values(meal,'zz-peer','microsoft:social-ms',old_id);
  insert into public.dinner_connection_events(connection_id,source_meal,kind) values(old_id,meal,'join');
  insert into public.dinner_abuse_reports(reporter_account,subject_account,connection_id,reason) values('microsoft:social-ms','zz-peer',old_id,'other');
  insert into public.dinner_social_limits values('microsoft:social-ms','report',date_trunc('day',now()),4),('social-google','report',date_trunc('day',now()),5);
  r:=public.meal_microsoft_action('social-ms','MS','link','{}','social-google');
  if r<>'{"linked":true}' then raise exception 'Link %',r; end if;
  if (select count(*) from public.dinner_connections where 'social-google' in(account_a,account_b))<>1 or
    (select state from public.dinner_connections where id=new_id)<>'removed' or exists(select 1 from public.dinner_connections where id=old_id) then raise exception 'Alias removed dedup'; end if;
  if not exists(select 1 from public.dinner_blocks where blocker_account='zz-peer' and blocked_account='social-google') or
    exists(select 1 from public.saved_group_members where saved_group_id=g) or exists(select 1 from public.dinner_invitation_targets where meal_id=meal) then raise exception 'Alias stricter block cleanup'; end if;
  if (select owner_account from public.saved_groups where id=g)<>'social-google' or
    not exists(select 1 from public.saved_group_exclusions where owner_account='social-google' and member_account='zz-peer') or
    (select used from public.dinner_social_limits where account='social-google' and kind='report')<>9 or
    not exists(select 1 from public.dinner_abuse_reports where reporter_account='social-google' and connection_id=new_id) then raise exception 'Alias records not rekeyed'; end if;
  if public.meal_microsoft_action('social-ms','MS','join',jsonb_build_object('invite',inv,'connect',1)) ? 'error' then raise exception 'Microsoft delegates join'; end if;
  delete from public.meal_plans where id=meal;
  if not exists(select 1 from public.dinner_connection_events where connection_id=new_id and source_meal is null) then raise exception 'Dinner deletion provenance'; end if;
  delete from public.saved_groups where id=g;
  if not exists(select 1 from public.dinner_connections where id=new_id) then raise exception 'Group deletion deleted connection'; end if;
end $$;
