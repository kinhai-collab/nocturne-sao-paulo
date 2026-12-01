-- Every fixture is rolled back by sql-pglite.test.cjs.
create function pg_temp.nt(who text, op text default 'notifications-list', body jsonb default '{}') returns jsonb
language sql as $$ select public.meal_social_action(who,'Display',op,body) $$;

-- NT1-3: exact recipients for every plan event; aliases, leavers, targets and blocks.
do $$
declare meal uuid; conn uuid; d jsonb; k text; got text[]; n integer; r jsonb;
begin
  assert public.dinner_notification_snapshot(jsonb_build_object('title','Supper','hostName',E'  Chloe\tSurname  '),'invited')=
    '{"title":"Supper","hostFirstName":"Chloe"}'::jsonb, 'Only first name across whitespace';
  insert into public.meal_microsoft_links values('nt-alias','nt-guest');
  d:=jsonb_build_object('title','Supper','hostName','Chloe Surname','duration',90,'timeZone','UTC',
    'times','[]'::jsonb,'restaurants','[]'::jsonb,'guests','["PRIVATE_GUEST"]'::jsonb,
    'attending','["PRIVATE_ATTENDANCE"]'::jsonb,'diet','PRIVATE_DIET','preferences','PRIVATE_PREFERENCES',
    'selectedTime','','restaurant','');
  insert into public.meal_plans(owner,details) values('nt-host',d) returning id into meal;
  insert into public.meal_plan_members(meal_id,account,display_name) values
    (meal,'nt-host','Chloe'),(meal,'nt-guest','PRIVATE_NAME'),(meal,'microsoft:nt-alias','PRIVATE_ALIAS'),
    (meal,'nt-other','PRIVATE_OTHER'),(meal,'nt-left','PRIVATE_LEFT'),
    (meal,'nt-blocked','PRIVATE_BLOCKED'),(meal,'nt-blocker','PRIVATE_BLOCKER');
  delete from public.meal_plan_members where meal_id=meal and account='nt-left';
  insert into public.dinner_blocks values('nt-host','nt-blocked',now()),('nt-blocker','nt-host',now());
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('nt-host','nt-target','Chloe','PRIVATE_TARGET','active') returning id into conn;
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id,state)
    values(meal,'nt-host','nt-target',conn,'invited');
  assert (select count(*)=1 from public.dinner_notifications where meal_id=meal and kind='invited' and recipient='nt-target');
  assert (select snapshot='{"title":"Supper","hostFirstName":"Chloe"}'::jsonb from public.dinner_notifications where meal_id=meal and kind='invited');
  -- An already-joined target and a link-only join produce no invitations.
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('nt-host','nt-other','Chloe','Other','active') returning id into conn;
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id,state)
    values(meal,'nt-host','nt-other',conn,'joined');
  assert (select count(*)=1 from public.dinner_notifications where meal_id=meal);
  update public.meal_plans set details=details||jsonb_build_object('selectedTime',now()+interval '4 days'),version=version+1 where id=meal;
  assert not exists(select 1 from public.dinner_notifications where meal_id=meal and kind<>'invited'), 'Date alone is quiet';
  update public.meal_plans set details=details||'{"restaurant":"Cedar"}',version=version+1 where id=meal;
  update public.meal_plans set details=details||jsonb_build_object('selectedTime',now()+interval '5 days'),version=version+1 where id=meal;
  update public.meal_plans set details=details||'{"restaurant":"Oak"}',version=version+1 where id=meal;
  foreach k in array array['plan_set','time_changed','place_changed'] loop
    select array_agg(recipient order by recipient) into got from public.dinner_notifications where meal_id=meal and kind=k;
    assert got=array['nt-guest','nt-other'], k||' exact recipients';
  end loop;
  select count(*) into n from public.dinner_notifications where meal_id=meal;
  -- All private-only mutations stay quiet: answers/RSVP, roster, diets, tries,
  -- required groups and unrelated plan fields never enter a notification.
  update public.meal_plan_members set response='{"attendance":"declined","times":["PRIVATE_TIME"]}' where meal_id=meal;
  update public.meal_plans set details=details||'{"guests":["Changed"],"attending":[],"status":"Booked","required":["PRIVATE_REQUIRED"]}',version=version+1 where id=meal;
  perform pg_temp.nt('nt-guest','diet-save','{"tags":["vegan"],"note":"PRIVATE_NOTE","consentVersion":1}');
  insert into public.meal_agent_preferences values(meal,'nt-host','PRIVATE_PREFERENCES','[{"kind":"days"}]',now());
  insert into public.meal_agent_tries(meal_id,request,status,options_hash) values(meal,'{"text":"PRIVATE_REQUEST"}','none','hash');
  insert into public.saved_groups(owner_account,title) values('nt-host','Private group');
  assert (select count(*)=n from public.dinner_notifications where meal_id=meal), 'NT2 private changes quiet';
  -- Clearing/reselecting does not resend first plan_set.
  update public.meal_plans set details=details||'{"selectedTime":"","restaurant":""}',version=version+1 where id=meal;
  update public.meal_plans set details=details||jsonb_build_object('selectedTime',now()+interval '5 days','restaurant','Oak'),version=version+1 where id=meal;
  assert (select count(*)=2 from public.dinner_notifications where meal_id=meal and kind='plan_set');
  update public.meal_plans set details=details||'{"cancelled":true}',version=version+1 where id=meal;
  select array_agg(recipient order by recipient) into got from public.dinner_notifications where meal_id=meal and kind='cancelled';
  assert got=array['nt-guest','nt-other'], 'Cancelled exact recipients';
  assert not exists(select 1 from public.dinner_notifications where meal_id=meal and snapshot::text ~ 'PRIVATE_|Surname|attendance|response|diet|preferences|guest|count');
  -- Owner-only read/open, wrong-owner/unknown are byte-identical neutral failures.
  select id into conn from public.dinner_notifications where meal_id=meal and recipient='nt-guest' limit 1;
  assert pg_temp.nt('nt-other','notification-open',jsonb_build_object('id',conn))='{"error":"unavailable"}'::jsonb;
  assert pg_temp.nt('nt-guest','notification-open',jsonb_build_object('id',conn))=jsonb_build_object('mealId',meal);
  delete from public.meal_plan_members where meal_id=meal and public.dinner_social_actor(account)='nt-guest';
  assert pg_temp.nt('nt-guest','notification-open',jsonb_build_object('id',conn))='{"error":"unavailable"}'::jsonb;
  delete from public.meal_plans where id=meal;
  assert not exists(select 1 from public.dinner_notifications where meal_id=meal), 'Dinner deletion cascades';
end $$;

-- NT1 reminder: only own response is used, no answer is eligible; exact 24h edge.
do $$
declare meal uuid; conn uuid; d jsonb; who text; got text[]; r jsonb;
begin
  d:=jsonb_build_object('title','Reminder supper','hostName','Host','duration',90,'timeZone','America/Toronto',
    'selectedTime',now()+interval '24 hours','restaurant','Cedar');
  insert into public.meal_plans(owner,details) values('nr-host',d) returning id into meal;
  insert into public.meal_plan_members values
    (meal,'nr-host','Host',null),(meal,'nr-blank','Blank',null),
    (meal,'nr-yes','Yes','{"attendance":"going"}'),(meal,'nr-maybe','Maybe','{"attendance":"maybe"}'),
    (meal,'nr-no','No','{"attendance":"declined"}'),(meal,'nr-blocked','Blocked',null),
    (meal,'nr-blocker','Blocker',null),(meal,'nr-left','Left',null);
  insert into public.dinner_blocks values('nr-host','nr-blocked',now()),('nr-blocker','nr-host',now());
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('nr-host','nr-target','Host','Target','active') returning id into conn;
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id)
    values(meal,'nr-host','nr-target',conn);
  delete from public.meal_plan_members where meal_id=meal and account='nr-left';
  foreach who in array array['nr-host','nr-blank','nr-yes','nr-maybe','nr-no','nr-blocked','nr-blocker','nr-left','nr-target'] loop
    perform pg_temp.nt(who);perform pg_temp.nt(who);
  end loop;
  select array_agg(recipient order by recipient) into got from public.dinner_notifications where meal_id=meal and kind='reminder';
  assert got=array['nr-blank','nr-maybe','nr-yes'], 'Own Not going excludes only that member; retry dedupes';
  assert (select snapshot=jsonb_build_object('title','Reminder supper','time',d->>'selectedTime','restaurant','Cedar','timeZone','America/Toronto')
    from public.dinner_notifications where meal_id=meal and kind='reminder' limit 1);
  -- Neither just outside the window, a past time, missing restaurant nor cancellation reminds.
  foreach d in array array[
    jsonb_build_object('selectedTime',now()+interval '24 hours 1 second','restaurant','Cedar'),
    jsonb_build_object('selectedTime',now(),'restaurant','Cedar'),
    jsonb_build_object('selectedTime',now()+interval '1 hour','restaurant',''),
    jsonb_build_object('selectedTime',now()+interval '1 hour','restaurant','Cedar','cancelled',true)
  ] loop
    insert into public.meal_plans(owner,details) values('nr-host',d) returning id into meal;
    insert into public.meal_plan_members values(meal,'nr-outside','Outside',null);
    perform pg_temp.nt('nr-outside');
    assert not exists(select 1 from public.dinner_notifications where meal_id=meal and kind='reminder');
  end loop;
  -- Conflicting provider aliases never let a different person's response decide.
  insert into public.meal_microsoft_links values('nr-ms','nr-canonical');
  insert into public.meal_plans(owner,details) values('nr-host',jsonb_build_object('selectedTime',now()+interval '1 hour','restaurant','Cedar')) returning id into meal;
  insert into public.meal_plan_members values(meal,'nr-canonical','Canonical','{"attendance":"declined"}'),(meal,'microsoft:nr-ms','Alias','{"attendance":"going"}');
  perform pg_temp.nt('microsoft:nr-ms');
  assert not exists(select 1 from public.dinner_notifications where meal_id=meal and kind='reminder');
end $$;

-- NT1 suggestions: inserts only, one/account/UTC day, expiry only on own load.
do $$
declare c uuid; cb uuid; n integer; r jsonb;
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('ns-a','ns-b','PRIVATE_A','PRIVATE_B','pending') returning id into c;
  insert into public.dinner_connection_suggestions(connection_id) values(c);
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('ns-a','ns-c','PRIVATE_A','PRIVATE_C','pending') returning id into cb;
  insert into public.dinner_connection_suggestions(connection_id) values(cb);
  assert (select count(*)=1 from public.dinner_notifications where recipient='ns-a' and kind='suggestions');
  assert (select count(*)=1 from public.dinner_notifications where recipient='ns-b' and kind='suggestions');
  select count(*) into n from public.dinner_notifications;
  perform pg_temp.nt('ns-b','suggestion-confirm',jsonb_build_object('id',c));
  perform pg_temp.nt('ns-c','suggestion-dismiss',jsonb_build_object('id',cb));
  perform pg_temp.nt('ns-a');perform pg_temp.nt('ns-a');
  assert (select count(*)=n from public.dinner_notifications), 'Peer confirm/dismiss and repeated loads are quiet';
  update public.dinner_connection_suggestions set expires_at=now()+interval '7 days' where connection_id in(c,cb);
  assert not exists(select 1 from public.dinner_notifications where kind='suggestions_expiring');
  perform pg_temp.nt('ns-a');perform pg_temp.nt('ns-a');
  assert (select count(*)=2 from public.dinner_notifications where recipient='ns-a' and kind='suggestions_expiring'), 'Once per pending suggestion; ignores peer activity';
  perform pg_temp.nt('ns-b');perform pg_temp.nt('ns-c');
  assert not exists(select 1 from public.dinner_notifications where recipient in('ns-b','ns-c') and kind='suggestions_expiring'), 'Own confirm/dismiss suppresses expiry';
  assert not exists(select 1 from public.dinner_notifications where kind in('suggestions','suggestions_expiring') and snapshot<>'{}'::jsonb);
end $$;

-- NT4/6: 30/page, owner-only mark, all-read, 60d purge and verified rekey.
-- Exercise the real rename/delegate chain, including explicit link consent.
do $$
declare meal uuid; link uuid; conn uuid; n integer; d jsonb; r jsonb; v integer;
begin
  d:=jsonb_build_object('title','RPC supper','hostName','Chloe Smith','duration',90,'timeZone','UTC',
    'selectedTime','','restaurant','','times',jsonb_build_array(to_char(now()+interval '4 days','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    'restaurants','["Cedar"]'::jsonb,'guests','[]'::jsonb,'attending','[]'::jsonb,'status','Unbooked','location','City');
  r:=public.meal_planner_action('nx-host','Chloe','create',jsonb_build_object('details',d));
  meal:=(r->>'id')::uuid;
  assert meal is not null, 'Real create succeeds';
  select invite into link from public.meal_plans where id=meal;
  r:=public.meal_planner_action('nx-guest','PRIVATE_GUEST','join',jsonb_build_object('invite',link,'connect',1));
  assert r->>'connected'='true', 'Explicit new connection succeeds';
  assert not exists(select 1 from public.dinner_notifications where meal_id=meal), 'No join or new-connection notification';
  select id into conn from public.dinner_connections where account_a='nx-guest' and account_b='nx-host';
  r:=pg_temp.nt('nx-host','targets-set',jsonb_build_object('mealId',meal,'targets',jsonb_build_array(conn)));
  assert r='{"ok":true}'::jsonb;
  assert not exists(select 1 from public.dinner_notifications where meal_id=meal), 'Joined targets never send invited';
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('nx-host','nx-target','Chloe','PRIVATE_TARGET','active') returning id into conn;
  r:=pg_temp.nt('nx-host','targets-set',jsonb_build_object('mealId',meal,'targets',jsonb_build_array(conn)));
  assert r='{"ok":true}'::jsonb;
  perform pg_temp.nt('nx-host','targets-set',jsonb_build_object('mealId',meal,'targets',jsonb_build_array(conn)));
  assert (select count(*)=1 from public.dinner_notifications where meal_id=meal and kind='invited' and recipient='nx-target'), 'Invited retry dedupes';
  select version into v from public.meal_plans where id=meal;
  d:=d||jsonb_build_object('selectedTime',d->'times'->>0,'restaurant','Cedar');
  r:=public.meal_planner_action('nx-host','Chloe','manage',jsonb_build_object('id',meal,'version',v,'details',d));
  assert not(r ? 'error'), 'Real manage succeeds';
  assert (select count(*)=1 from public.dinner_notifications where meal_id=meal and kind='plan_set' and recipient='nx-guest');
  assert not exists(select 1 from public.dinner_notifications where meal_id=meal and kind='plan_set' and recipient='nx-target');
  select count(*) into n from public.dinner_notifications;
  perform public.meal_planner_action('nx-host','Chloe','manage',jsonb_build_object('id',meal,'version',v,'details',d));
  perform public.meal_planner_action('nx-guest','Guest','rsvp',jsonb_build_object('id',meal,'attendance','declined'));
  perform pg_temp.nt('nx-host','connection-remove',jsonb_build_object('id',conn));
  perform pg_temp.nt('nx-host','block',jsonb_build_object('id',conn));
  perform pg_temp.nt('nx-host','unblock',jsonb_build_object('id',conn));
  perform pg_temp.nt('nx-host','stop-inclusion',jsonb_build_object('id',conn));
  perform pg_temp.nt('nx-host','report',jsonb_build_object('id',conn,'reason','spam'));
  assert (select count(*)=n from public.dinner_notifications), 'Retries, RSVP, removal, blocks, reports, group exclusions stay quiet';
end $$;

do $$
declare r jsonb; ids jsonb; n integer; who text; f regprocedure;
begin
  insert into public.dinner_notifications(recipient,kind,snapshot,dedupe_key,created_at)
    select 'np-owner','suggestions','{}','page:'||v,now()-make_interval(mins=>v) from generate_series(1,65) v;
  r:=pg_temp.nt('np-owner');
  assert jsonb_array_length(r->'items')=30 and (r->>'hasMore')::boolean and (r->>'unread')::int=65;
  assert r->'items'->0->>'createdAt'>r->'items'->29->>'createdAt', 'Newest first';
  select jsonb_agg(v->>'id') into ids from jsonb_array_elements(r->'items') v;
  assert pg_temp.nt('np-stranger')->'items'='[]'::jsonb;
  assert pg_temp.nt('np-stranger','notifications-read',jsonb_build_object('ids',ids))='{"error":"unavailable"}'::jsonb;
  assert pg_temp.nt('np-stranger','notifications-read',jsonb_build_object('ids',jsonb_build_array(gen_random_uuid())))='{"error":"unavailable"}'::jsonb;
  assert (pg_temp.nt('np-owner','notifications-count')->>'unread')::int=65, 'Foreign ids cannot mark';
  perform pg_temp.nt('np-owner','notifications-read',jsonb_build_object('ids',ids));
  assert (pg_temp.nt('np-owner','notifications-count')->>'unread')::int=35;
  r:=pg_temp.nt('np-owner','notifications-list','{"offset":30}');
  assert jsonb_array_length(r->'items')=30 and (r->>'hasMore')::boolean;
  r:=pg_temp.nt('np-owner','notifications-list','{"offset":60}');
  assert jsonb_array_length(r->'items')=5 and not (r->>'hasMore')::boolean;
  assert pg_temp.nt('np-owner','notifications-read-all')='{"unread":0}'::jsonb;
  insert into public.dinner_notifications(recipient,kind,snapshot,dedupe_key,created_at) values
    ('np-owner','suggestions','{}','old',now()-interval '60 days'),
    ('np-stranger','suggestions','{}','old',now()-interval '61 days'),
    ('np-owner','suggestions','{}','retained',now()-interval '60 days'+interval '1 second');
  perform pg_temp.nt('np-owner');
  assert not exists(select 1 from public.dinner_notifications where dedupe_key='old');
  assert exists(select 1 from public.dinner_notifications where dedupe_key='retained');
  insert into public.dinner_notifications(recipient,kind,snapshot,dedupe_key) values('microsoft:np-ms','suggestions','{}','linked');
  insert into public.meal_microsoft_links values('np-ms','np-linked');
  assert pg_temp.nt('microsoft:np-ms')=pg_temp.nt('np-linked');
  assert not exists(select 1 from public.dinner_notifications where recipient='microsoft:np-ms');
  assert pg_temp.nt('np-owner','notifications-foreign')='{"error":"unavailable"}'::jsonb;
  assert pg_temp.nt('np-owner','notifications-list','{"offset":-1}')='{"error":"unavailable"}'::jsonb;
  assert (select relrowsecurity from pg_class where oid='public.dinner_notifications'::regclass);
  foreach who in array array['anon','authenticated'] loop
    assert not has_table_privilege(who,'public.dinner_notifications','select,insert,update,delete');
    for f in select p.oid::regprocedure from pg_proc p join pg_namespace ns on ns.oid=p.pronamespace
      where ns.nspname='public' and (p.proname like 'dinner_notification%' or p.proname in('meal_social_action','meal_social_before_notifications','dinner_social_prune','dinner_social_prune_before_notifications')) loop
      assert not has_function_privilege(who,f,'execute'), f::text||' service only';
    end loop;
  end loop;
end $$;
