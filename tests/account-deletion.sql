-- Everything uses synthetic identities in the harness's rollback transaction.
do $$
declare
  g constant text:='erase-google'; ms constant text:='erase-ms'; alias constant text:='microsoft:erase-ms';
  guest constant text:='remaining-guest'; host constant text:='another-host';
  d jsonb:='{"title":"Dinner","hostName":"Erase Me","location":"Toronto","timeZone":"UTC","duration":90,
    "times":["2099-04-18T18:00:00Z"],"restaurants":["Cafe","Bistro"],"selectedTime":"","restaurant":"",
    "calendarEnabled":true,"guests":["Erase Me","A friend"],"attending":["Erase Me","A friend"],
    "venues":[{"name":"Cafe","placeId":"place","oldPrivateField":"Erase Me"}],
    "legacyResponses":[{"name":"Erase Me","account":"erase-google","times":["secret"]}]}';
  ballot jsonb:='{"times":["2099-04-18T18:00:00Z"],"restaurants":["Cafe"],"attendance":"maybe",
    "calendarAccept":true,"confirmedSchedule":["old"],"legacy":{"name":"Erase Me","account":"erase-google"}}';
  upcoming uuid; finished uuid; finalized uuid; joined uuid; another_joined uuid; never_answered uuid; invite_code uuid;
  conn uuid; own_group uuid; other_group uuid; own_list uuid; report_id uuid; tombstone text; guest_key text;
  action text; rpc constant text:='public.meal_delete_account(text,boolean,text)'; r jsonb; record_json jsonb; tbl record;
begin
  assert not has_function_privilege('anon',rpc,'execute');
  assert not has_function_privilege('authenticated',rpc,'execute');
  assert has_function_privilege('service_role',rpc,'execute');
  assert public.meal_delete_account(null,false) ? 'error';
  assert public.meal_delete_account('deleted:synthetic',false) ? 'error';
  assert public.meal_delete_account(g,null) ? 'error';
  insert into public.meal_microsoft_links values(ms,g);
  insert into public.meal_plans(owner,details) values(g,d) returning id,invite into upcoming,invite_code;
  insert into public.meal_plans(owner,details) values(alias,d||'{"times":["2001-04-18T18:00:00Z"],
    "selectedTime":"2001-04-18T18:00:00Z","restaurant":"Cafe"}') returning id into finished;
  insert into public.meal_plans(owner,details) values(g,d||'{"selectedTime":"2099-04-18T18:00:00Z","restaurant":"Cafe"}')
    returning id into finalized;
  d:=d||'{"hostName":"Other host","guests":["erase-google","A friend"],"attending":["erase@example.test","A friend"],
    "venues":[{"name":"Cafe","placeId":"place","otherHostField":"keep"}],"otherHostField":"keep"}';
  insert into public.meal_plans(owner,details) values(host,d||'{"guests":["Erase Me","erase-google","A friend"]}') returning id into joined;
  insert into public.meal_plans(owner,details) values(host,d||'{"selectedTime":"2099-04-18T18:00:00Z","restaurant":"Cafe",
    "guests":["Sam","A friend"],"attending":["Sam"]}') returning id into another_joined;
  insert into public.meal_plans(owner,details) values(host,d) returning id into never_answered;
  insert into public.meal_plan_members values
    (upcoming,g,'Erase Me',ballot),(upcoming,guest,'Friend',null),(finished,guest,'Friend',null),(finalized,guest,'Friend',null),
    (joined,g,'Erase Me',ballot),(joined,alias,'Erase alias','{"restaurants":["Bistro"]}'),(joined,guest,'Friend',null),
    (another_joined,alias,'Sam',ballot||'{"attendance":"going"}'),(another_joined,guest,'Sam','{"attendance":"going"}'),
    (never_answered,g,'Erase Me',null);
  insert into public.meal_remembered_sessions(token_hash,account,display_name,microsoft) values
    ('old-web',g,'Erase Me',false),('old-app',ms,'Erase alias',true),('keep',guest,'Friend',false);
  insert into public.meal_calendar_oauth_states values
    ('pending',alias,'microsoft','verifier','nonce','theme',null,now()+interval '5 minutes');
  insert into public.meal_calendar_connections(account,provider,subject,email,refresh_cipher,scopes)
    values(alias,'microsoft','mailbox-id','erase@example.test','cipher','scopes');
  insert into public.meal_calendar_profiles(account,email) values
    (g,'erase-google@example.test'),(alias,'erase@example.test'),(guest,'friend@example.test');
  insert into public.meal_calendar_events(meal_id,account,provider,email) values(upcoming,g,'google','erase-google@example.test');
  insert into public.meal_calendar_replies(meal_id,account,provider) values(upcoming,guest,'google'),(joined,alias,'microsoft');
  perform public.meal_calendar_enqueue(upcoming);
  insert into public.meal_agent_preferences(meal_id,owner,text,constraints) values(upcoming,g,'Erase Me','[{}]');
  insert into public.meal_agent_tries(meal_id,request,status,options_hash) values(upcoming,'{"text":"Erase Me"}','checking','hash');
  insert into public.meal_diet_profiles(account,note,consent_version,consented_at) values(g,'Erase Me',1,now()),(guest,'keep-me',1,now());
  insert into public.meal_place_lists(owner_account,name) values(alias,'Erase Me') returning id into own_list;
  insert into public.meal_place_list_items(list_id,name,position) values(own_list,'Private place',0);
  insert into public.meal_place_list_imports values(g,gen_random_uuid(),1,now());
  insert into public.meal_restaurant_suggestions values(joined,alias);
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state) values(g,guest,'Erase Me','Friend','pending') returning id into conn;
  insert into public.dinner_connection_events(connection_id,source_meal,kind) values(conn,upcoming,'join');
  insert into public.dinner_connection_suggestions(connection_id) values(conn);
  insert into public.dinner_suggestion_optouts(account) values(alias);
  insert into public.saved_groups(owner_account,title) values(g,'Erase Me') returning id into own_group;
  insert into public.saved_groups(owner_account,title) values(guest,'Keep group') returning id into other_group;
  insert into public.saved_group_members(saved_group_id,member_account,connection_id) values(own_group,guest,conn),(other_group,g,conn);
  insert into public.saved_group_shares(group_id,viewer_account,grant_version) values(other_group,g,1);
  insert into public.saved_group_exclusions(owner_account,member_account) values(guest,g),(g,host);
  insert into public.dinner_blocks(blocker_account,blocked_account) values(alias,guest),(guest,g);
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id) values(upcoming,g,guest,conn);
  insert into public.dinner_abuse_reports(reporter_account,subject_account,reason,text) values(g,guest,'other','Erase Me'),(host,alias,'other','Erase Me');
  insert into public.dinner_abuse_reports(reporter_account,subject_account,reason) values(guest,host,'other') returning id into report_id;
  insert into public.dinner_social_limits values(g,'join',now(),1);
  insert into public.dinner_notifications(recipient,kind,meal_id,snapshot,dedupe_key) values
    (alias,'suggestions',null,'{}','erase-notification'),(guest,'invited',upcoming,'{"title":"Dinner","hostFirstName":"Erase"}','keep-invite');
  set local role service_role;
  assert public.meal_delete_account(ms,true,'old-web') ? 'error';
  assert public.meal_delete_account(ms,true,'old-app')='{"ok":true}'::jsonb;
  assert public.meal_planner_action(g,'Fresh','list','{}')='[]'::jsonb;
  assert public.meal_microsoft_action(ms,'Fresh','list','{}')='[]'::jsonb;
  assert public.meal_social_action(g,'Fresh','notifications-count','{}')='{"unread":0}'::jsonb;
  reset role;
  -- Only planner tables are in scope. The database is shared with other projects.
  for tbl in select tablename from pg_tables where schemaname='public'
    and tablename ~ '^(meal_|dinner_|saved_group)' loop
    execute format('select coalesce(jsonb_agg(to_jsonb(t)),''[]''::jsonb) from public.%I t',tbl.tablename) into record_json;
    assert record_json::text !~* 'erase-google|erase-ms|erase me|erase alias|erase@example.test|"hostFirstName": "Erase"',
      'Personal data persisted in '||tbl.tablename;
  end loop;
  assert not exists(select 1 from public.meal_remembered_sessions where token_hash in ('old-web','old-app'));
  assert exists(select 1 from public.meal_remembered_sessions where token_hash='keep');
  assert not exists(select 1 from public.dinner_connection_events where connection_id=conn);
  assert not exists(select 1 from public.dinner_connection_suggestions where connection_id=conn);
  assert not exists(select 1 from public.saved_groups where id=own_group);
  assert (select version=2 and title='Keep group' from public.saved_groups where id=other_group);
  assert exists(select 1 from public.dinner_abuse_reports where id=report_id);
  assert exists(select 1 from public.meal_diet_profiles where account=guest and note='keep-me');
  assert not exists(select 1 from public.meal_place_list_items where list_id=own_list);
  assert (select count(*)=3 and count(distinct owner)=3 and bool_and(details->>'hostName'='Your host'
    and details->'hostRemoved'='true' and coalesce(details->>'cancelled','false')='false') from public.meal_plans
    where id in(upcoming,finished,finalized));
  assert (select details->>'selectedTime'='2001-04-18T18:00:00Z' from public.meal_plans where id=finished);
  assert not exists(select 1 from public.meal_agent_results where meal_id=upcoming);
  assert not exists(select 1 from public.meal_agent_tries where meal_id=upcoming);
  assert not exists(select 1 from public.meal_calendar_jobs where meal_id=upcoming);
  select owner into tombstone from public.meal_plans where id=upcoming;
  select account into strict guest_key from public.meal_plan_members where meal_id=joined and account like 'deleted:%';
  assert guest_key<>tombstone;
  assert (select display_name='' and response='{"times":["2099-04-18T18:00:00Z"],"restaurants":["Cafe"],"attendance":"maybe"}'
    from public.meal_plan_members where meal_id=joined and account=guest_key);
  assert (select count(*)=1 and bool_and(account<>guest_key and account<>tombstone and response->>'attendance'='going')
    from public.meal_plan_members where meal_id=another_joined and account like 'deleted:%');
  assert not exists(select 1 from public.meal_plan_members where meal_id=never_answered);
  assert (select details->'guests'='["A friend"]' and details->'attending'='["A friend"]' from public.meal_plans where id=joined);
  assert (select details->'guests'='["Sam","A friend"]' and details->'attending'='["Sam"]' from public.meal_plans where id=another_joined);
  assert exists(select 1 from public.meal_calendar_profiles where account=guest);
  assert (select details->>'otherHostField'='keep' and details->'venues'->0->>'otherHostField'='keep'
    from public.meal_plans where id=joined), 'The other host retains dinner and venue details';
  assert not exists(select 1 from public.meal_calendar_events where meal_id=upcoming);
  assert not exists(select 1 from public.meal_calendar_replies where meal_id in(upcoming,joined));

  -- The harness service role lacks the production BYPASSRLS attribute. Use the
  -- fixture owner to exercise the existing invoker-rights matcher and its guards.
  foreach action in array array[g,alias,guest] loop
    assert public.meal_planner_action(action,'X','manage',jsonb_build_object('id',upcoming,'version',2,'details',d||'{"cancelled":true}')) ? 'error';
    assert public.meal_social_action(action,'X','targets-set',jsonb_build_object('mealId',upcoming,'targets','[]'::jsonb)) ? 'error';
    assert public.meal_social_action(action,'X','agent-preferences-clear',jsonb_build_object('id',upcoming)) ? 'error';
    assert public.meal_agent_begin(upcoming,action,true) ? 'error';
    assert public.meal_agent_begin(upcoming,action) ? 'error';
    assert public.meal_agent_count(upcoming,action,0,'{}','hash') ? 'error';
    assert public.meal_agent_finish(upcoming,action,0,gen_random_uuid(),'none',null,'[]','hash') ? 'error';
    assert public.meal_agent_save(upcoming,action,0,'none',null,'hash') ? 'error';
  end loop;
  assert not(public.meal_planner_action(guest,'Friend','vote',jsonb_build_object('id',upcoming,'vote',
    '{"times":["2099-04-18T18:00:00Z"],"restaurants":["Cafe"]}'::jsonb)) ? 'error');
  assert not(public.meal_planner_action(guest,'Friend','rsvp',jsonb_build_object('id',finalized,'attendance','going')) ? 'error');
  assert public.meal_planner_action('new-guest','New','join',jsonb_build_object('invite',invite_code,'connect',1))=
    jsonb_build_object('id',upcoming,'connected',false);
  perform public.meal_social_action(guest,'Friend','suggestions-list','{}');
  perform public.meal_social_action(host,'Other host','notifications-list','{}');
  select v into strict r from jsonb_array_elements(public.meal_planner_action(guest,'Friend','list','{}')) v where v->>'id'=upcoming::text;
  assert r @> '{"organizer":false,"hostRemoved":true,"hostName":"Your host","invite":null,"guests":[],"attending":[],
    "hasOtherResponses":false,"responses":[],"attendanceResponses":[],"restaurantTallies":[],"joinedCount":0}';
  assert r->'myVote'->'restaurants'='["Cafe"]';
  assert r::text !~ 'deleted:|memberRef|agentResult|legacyResponses';
  select v into strict r from jsonb_array_elements(public.meal_planner_action(host,'Other host','list','{}')) v where v->>'id'=joined::text;
  assert r @> '{"organizer":true,"hasOtherResponses":true,"restaurantTallies":[{"value":"Cafe","count":1},{"value":"Bistro","count":0}]}',
    'The remaining host still sees anonymous restaurant totals, including the retained response';
  assert r::text !~ 'deleted:|"maybe"|legacyResponses';
  select v into strict r from jsonb_array_elements(public.meal_planner_action(host,'Other host','list','{}')) v where v->>'id'=another_joined::text;
  assert r->'attendanceResponses'='[{"name":"Sam","attendance":"going"}]'::jsonb,
    'Only the remaining guest appears by name in the Going list';
  assert public.meal_agent_begin(joined,host,true)->'participants' @> jsonb_build_array(
    jsonb_build_object('memberRef',guest_key,'times',ballot->'times')), 'Matcher still consumes anonymous availability';
  assert not exists(select 1 from public.dinner_connections where account_a like 'deleted:%' or account_b like 'deleted:%' or account_a='' or account_b='');
  assert not exists(select 1 from public.dinner_notifications where recipient like 'deleted:%' or recipient='');
  perform public.dinner_notification_members(joined,host,'cancelled',d,'anonymous-skip');
  assert not exists(select 1 from public.dinner_notifications where recipient like 'deleted:%' or recipient='');
  update public.meal_plans set details=details||'{"cancelled":true}' where id=joined;
  perform public.purge_meal_scheduling_data(now(),joined);
  assert (select not(response ? 'times') and response->'restaurants'='["Cafe"]' from public.meal_plan_members where account=guest_key);
  assert public.meal_delete_account(g,false)='{"ok":true}'::jsonb;
  -- A still-valid upstream sign-in starts an empty planner. Old Enkai sessions stay invalid.
  insert into public.meal_remembered_sessions(token_hash,account,display_name,microsoft)
    values('fresh-session',g,'Fresh',false);
  assert not(public.meal_planner_action(g,'Fresh','create',jsonb_build_object('details',d)) ? 'error');
  assert public.meal_delete_account(g,false,'old-web') ? 'error';
  assert jsonb_array_length(public.meal_planner_action(g,'Fresh','list','{}'))=1;
  assert public.meal_microsoft_action(ms,'Fresh','list','{}')='[]'::jsonb;
end $$;

-- Raw provider subjects occupy separate namespaces, even if their text matches.
do $$
declare who constant text:='same-sub'; d jsonb:='{"title":"Dinner","times":[],"restaurants":[],"duration":90}'; id_ms uuid; id_google uuid;
begin
  insert into public.meal_plans(owner,details) values(who,d) returning id into id_google;
  insert into public.meal_plans(owner,details) values('microsoft:'||who,d) returning id into id_ms;
  insert into public.meal_remembered_sessions(token_hash,account,display_name,microsoft) values('google-token',who,'Google',false),('ms-token',who,'Outlook',true);
  assert public.meal_delete_account(who,false)='{"ok":true}'::jsonb;
  assert (select owner='microsoft:'||who from public.meal_plans where id=id_ms);
  assert exists(select 1 from public.meal_remembered_sessions where token_hash='ms-token');
  assert not exists(select 1 from public.meal_remembered_sessions where token_hash='google-token');
  assert (select details->>'hostRemoved'='true' from public.meal_plans where id=id_google);
  assert public.meal_delete_account(who,true)='{"ok":true}'::jsonb;
  assert (select details->>'hostRemoved'='true' from public.meal_plans where id=id_ms);
  assert not exists(select 1 from public.meal_remembered_sessions where token_hash='ms-token');
end $$;
