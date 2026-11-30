-- Run all migrations, execute in a transaction, then roll back.
do $$
declare meal uuid; invitation uuid; conn uuid; r jsonb; before_list jsonb; n integer; role_name text; fn text;
  table_name text; rows_before jsonb; rows_after jsonb; snapshot jsonb:='{}';
begin
  insert into public.meal_plans(owner,details)
    values('report-host-private','{"title":"Invitation","hostName":"Host","duration":90}')
    returning id,invite into meal,invitation;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('report-guest-private','report-host-private','Guest','Host','active') returning id into conn;
  before_list:=public.meal_social_action('report-host-private','Host','connections-list','{}');
  r:=public.meal_social_action('report-guest-private','Guest','report',jsonb_build_object('id',conn,'reason','private_info'));
  assert r ? 'receipt' and r->'ok'='true'::jsonb, 'private_info accepted for a connection';
  assert exists(select 1 from public.dinner_abuse_reports where id=(r->>'receipt')::uuid
    and reason='private_info' and subject_account='report-host-private' and connection_id=conn), 'Reason stored';
  select count(*) into n from public.dinner_abuse_reports;
  r:=public.meal_social_action('report-guest-private','Guest','report',jsonb_build_object('id',conn,'reason','unknown'));
  assert r='{"error":"unavailable"}'::jsonb, 'Unknown connection report reason rejected';
  assert (select count(*) from public.dinner_abuse_reports)=n, 'Unknown reason writes no report';
  begin
    insert into public.dinner_abuse_reports(reporter_account,reason) values('report-guest-private','unknown');
    raise exception 'Unknown reason passed the table constraint';
  exception when check_violation then null;
  end;

  -- Viewing uses only the same read-only lookup as the edge preview. Snapshot
  -- every public table so reports, quotas, membership and any access logs stay unchanged.
  for table_name in select tablename from pg_tables where schemaname='public' loop
    execute format('select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),''[]'') from public.%I t',table_name) into rows_before;
    snapshot:=snapshot||jsonb_build_object(table_name,rows_before);
  end loop;
  perform id,details from public.meal_plans where invite=invitation;
  perform id,owner from public.meal_plans where invite=invitation;
  perform meal_id from public.meal_plan_members where meal_id=meal and account='report-link-private';
  for table_name in select tablename from pg_tables where schemaname='public' loop
    execute format('select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),''[]'') from public.%I t',table_name) into rows_after;
    assert rows_after=snapshot->table_name, 'Viewing writes no rows to '||table_name;
  end loop;

  -- Possessing a meal UUID alone grants no reporting or dinner access.
  assert public.meal_social_action('report-link-private','Link guest','report',
    jsonb_build_object('mealId',meal,'reason','private_info'))='{"error":"unavailable"}'::jsonb;
  insert into public.meal_microsoft_links(microsoft_sub,google_sub) values
    ('report-host-alias','report-host-private'),('report-link-alias','report-link-private');
  -- Legacy owner aliases and alias actors must both resolve to canonical accounts.
  update public.meal_plans set owner='microsoft:report-host-alias' where id=meal;
  r:=public.meal_social_action('microsoft:report-link-alias','Link guest','report',
    jsonb_build_object('invite',invitation,'reason','private_info','text','Link report'));
  assert r ? 'receipt', 'Link guest can report before joining';
  assert exists(select 1 from public.dinner_abuse_reports where id=(r->>'receipt')::uuid
    and reporter_account='report-link-private' and subject_account='report-host-private' and meal_id=meal
    and connection_id is null and reason='private_info' and text='Link report'), 'Canonical dinner context has no connection';
  assert not exists(select 1 from public.meal_plan_members where meal_id=meal), 'Reporting never joins';
  assert not exists(select 1 from public.dinner_invitation_targets where meal_id=meal), 'Reporting never creates a target';
  assert public.meal_planner_action('report-link-private','Link guest','list','{}')='[]'::jsonb, 'Reporting gives no dinner access';
  select count(*) into n from public.dinner_abuse_reports;
  assert public.meal_social_action('report-link-private','Link guest','report',jsonb_build_object('invite',invitation,'reason','unknown'))
    ='{"error":"unavailable"}'::jsonb, 'Unknown dinner reason rejected';
  assert public.meal_social_action('report-link-private','Link guest','report',jsonb_build_object('invite',gen_random_uuid(),'reason','spam'))
    ='{"error":"unavailable"}'::jsonb, 'Unknown invite is neutral';
  assert public.meal_social_action('report-host-private','Host','report',jsonb_build_object('invite',invitation,'reason','spam'))
    ='{"error":"unavailable"}'::jsonb, 'Canonical owner cannot report an alias-owned dinner';
  assert public.meal_social_action('microsoft:report-host-alias','Host','report',jsonb_build_object('invite',invitation,'reason','spam'))
    ='{"error":"unavailable"}'::jsonb, 'Alias owner cannot report own invitation';
  assert (select count(*) from public.dinner_abuse_reports)=n, 'Rejected reports write no report';
  assert (select used from public.dinner_social_limits where account='report-link-private' and kind='report')=1,
    'Unknown reason and invite do not consume report quota';
  assert not exists(select 1 from public.dinner_social_limits where account='report-host-private' and kind='report'),
    'Self report does not consume quota';

  perform public.meal_planner_action('report-member-private','Member','join',jsonb_build_object('invite',invitation));
  assert public.meal_social_action('report-member-private','Member','report',jsonb_build_object('mealId',meal,'reason','private_info')) ? 'receipt',
    'Joined guest can report by mealId without a connection';
  insert into public.dinner_invitation_targets(meal_id,target_account,host_account,connection_id)
    values(meal,'report-guest-private','report-host-private',conn);
  assert public.meal_social_action('report-guest-private','Guest','report',jsonb_build_object('mealId',meal,'reason','spam')) ? 'receipt',
    'Target can still report by mealId before joining';
  assert public.meal_social_action('report-host-private','Host','report',jsonb_build_object('mealId',meal,'reason','spam'))
    ='{"error":"unavailable"}'::jsonb, 'Self dinner report rejected';

  assert public.meal_social_action('report-host-private','Host','reports-list','{}')='{"error":"unavailable"}'::jsonb,
    'Reported account cannot read reports';
  assert public.meal_social_action('report-host-private','Host','connections-list','{}')=before_list, 'Report is invisible to subject';
  assert not exists(select 1 from public.dinner_blocks), 'Reports never block automatically';
  assert (select state from public.dinner_connections where id=conn)='active', 'Reporting preserves connection';
  foreach role_name in array array['anon','authenticated'] loop
    assert not has_table_privilege(role_name,'public.dinner_abuse_reports','SELECT'), 'No client report access';
    foreach fn in array array['meal_social_action','meal_social_before_reports','meal_social_before_suggestions'] loop
      assert not has_function_privilege(role_name,'public.'||fn||'(text,text,text,jsonb)','EXECUTE'), 'RPC remains service-only';
      assert has_function_privilege('service_role','public.'||fn||'(text,text,text,jsonb)','EXECUTE'), 'Service can execute';
    end loop;
  end loop;
  -- Invite and mealId submissions share the existing daily report quota.
  for n in 1..9 loop
    assert public.meal_social_action('report-link-private','Link guest','report',jsonb_build_object('invite',invitation,'reason','spam')) ? 'receipt';
  end loop;
  select count(*) into n from public.dinner_abuse_reports;
  assert public.meal_social_action('microsoft:report-link-alias','Link guest','report',jsonb_build_object('invite',invitation,'reason','spam'))
    ='{"error":"unavailable"}'::jsonb, 'Invite report quota enforced across aliases';
  assert (select count(*) from public.dinner_abuse_reports)=n, 'Rate-limited invite writes no report';
  for n in 1..9 loop
    assert public.meal_social_action('report-member-private','Member','report',jsonb_build_object('invite',invitation,'reason','spam')) ? 'receipt';
  end loop;
  assert public.meal_social_action('report-member-private','Member','report',jsonb_build_object('mealId',meal,'reason','spam'))
    ='{"error":"unavailable"}'::jsonb, 'Invite reports also exhaust the mealId report quota';
end $$;

set local role authenticated;
do $$
begin
  begin
    perform * from public.dinner_abuse_reports;
    raise exception 'Reported client could read abuse reports';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
