-- Offline, transactional service-role fixtures. No personal scheduling data.
do $$
declare meal uuid; d jsonb; r jsonb; reservation jsonb; history jsonb; rev bigint; hash text; tid uuid; i integer; tab text; op text;
begin
  foreach tab in array array['meal_agent_preferences','meal_agent_tries'] loop
    assert (select relrowsecurity from pg_class where oid=('public.'||tab)::regclass);
    assert not has_table_privilege('anon','public.'||tab,'select,insert,update,delete');
    assert not has_table_privilege('authenticated','public.'||tab,'select,insert,update,delete');
    assert has_table_privilege('service_role','public.'||tab,'select,insert,update,delete');
  end loop;
  assert not has_function_privilege('anon','public.meal_agent_begin(uuid,text,boolean)','execute');
  assert not has_function_privilege('authenticated','public.meal_agent_count(uuid,text,bigint,jsonb,text)','execute');
  assert not has_function_privilege('anon','public.meal_agent_finish(uuid,text,bigint,uuid,text,timestamptz,jsonb,text)','execute');
  d:='{"title":"Conversation fixture","location":"Toronto","duration":90,"timeZone":"America/Toronto",
    "times":["2099-12-25T19:00:00.000Z","2099-12-24T19:00:00.000Z"],"restaurants":["Cedar"],
    "selectedTime":"","restaurant":"","guests":[],"attending":[],"status":"Unbooked"}';
  insert into public.meal_plans(owner,details) values('ft-host',d) returning id into meal;
  insert into public.meal_plan_members values(meal,'ft-host','Host','{"times":[]}'),(meal,'ft-guest','Guest','{"times":[]}'),(meal,'ft-other','Other','{"times":[]}');
  insert into public.meal_microsoft_links values('ft-alias','ft-host');
  foreach op in array array['agent-preferences-get','agent-preferences-set','agent-preferences-clear','agent-tries','agent-try-select'] loop
    assert public.meal_social_action('ft-guest','Guest',op,jsonb_build_object('id',meal))='{"error":"unavailable"}';
    assert public.meal_social_action('stranger','Other',op,jsonb_build_object('id',meal))='{"error":"unavailable"}';
    assert public.meal_social_action('ft-guest','Guest',op,jsonb_build_object('id',gen_random_uuid()))='{"error":"unavailable"}';
  end loop;
  assert public.meal_agent_begin(meal,'ft-guest',true)='{"error":"unavailable"}';
  assert public.meal_social_action('ft-host','Host','agent-unknown',jsonb_build_object('id',meal))='{"error":"unavailable"}';
  select input_rev into rev from public.meal_agent_results where meal_id=meal;
  r:=public.meal_social_action('microsoft:ft-alias','Host','agent-preferences-set',jsonb_build_object('id',meal,'text','PRIVATE_FT_TEXT after 7','constraints','[{"kind":"time","op":"after","value":1140,"label":"after 7 PM"}]'::jsonb));
  assert not(r ? 'error');
  assert r->'preferences'->>'text'='PRIVATE_FT_TEXT after 7';
  assert (select input_rev>rev from public.meal_agent_results where meal_id=meal),'Preference change invalidates results';
  assert (select owner='ft-host' from public.meal_agent_preferences where meal_id=meal);
  r:=public.meal_agent_begin(meal,'microsoft:ft-alias',true); rev:=(r->>'input_rev')::bigint;
  assert r->'constraints' @> '[{"kind":"time","value":1140}]';
  assert not(r ? 'diet') and not(r ? 'diets');
  hash:=public.meal_agent_options_hash(d);
  for i in 1..12 loop perform public.meal_agent_begin(meal,'ft-host',true); end loop;
  assert (select runs_count=0 from public.meal_agent_results where meal_id=meal),'Read/filter phase never consumes quota';
  for i in 1..6 loop
    reservation:=public.meal_agent_count(meal,'ft-host',rev,jsonb_build_object('scope','weekends','text','PRIVATE_FT_TEXT'),hash);
    assert not(reservation ? 'error'); tid:=(reservation->>'tryId')::uuid;
    r:=public.meal_agent_finish(meal,'ft-host',rev,tid,'works','2099-12-25T19:00:00Z','["One of your proposed options"]',hash);
    assert r->'agentResult'->>'status'='works';
  end loop;
  assert (select count(*)=6 from public.meal_agent_tries where meal_id=meal);
  assert public.meal_agent_count(meal,'ft-host',rev,'{}',hash)->>'error'='agent_limit','All retries share six runs';
  r:=public.meal_social_action('ft-host','Host','agent-tries',jsonb_build_object('id',meal));
  assert jsonb_array_length(r->'tries')=6 and (r->'tries'->0->>'canApprove')::boolean;
  assert public.meal_social_action('ft-host','Host','agent-try-select',jsonb_build_object('id',meal,'tryId',tid))->'agentResult'->>'status'='works';
  assert (select runs_count=6 from public.meal_agent_results where meal_id=meal),'Selecting history is not a retry';
  r:=public.meal_planner_action('ft-guest','Guest','list','{}');
  assert r::text !~ 'PRIVATE_FT|preferences|constraints|agentResult|reasons|tries';
  -- Invalidation keeps history but removes the current result.
  perform public.meal_social_action('ft-host','Host','agent-preferences-clear',jsonb_build_object('id',meal));
  assert not exists(select 1 from public.meal_agent_preferences where meal_id=meal);
  assert (select status is null and input_rev>rev and runs_count=6 from public.meal_agent_results where meal_id=meal);
  update public.meal_plans set details=jsonb_set(details,'{duration}','120') where id=meal;
  r:=public.meal_social_action('ft-host','Host','agent-tries',jsonb_build_object('id',meal));
  assert (r->'tries'->0->>'optionsChanged')::boolean and not(r->'tries'->0->>'canApprove')::boolean;
  assert public.meal_social_action('ft-host','Host','agent-try-select',jsonb_build_object('id',meal,'tryId',tid))='{"error":"unavailable"}';
  assert public.meal_agent_count(meal,'ft-host',rev,'{}',hash)->>'error'='stale','Concurrent edit cannot reserve a run';
  for i in 1..22 loop
    insert into public.meal_agent_tries(meal_id,created_at,request,status,options_hash)
      values(meal,clock_timestamp()+make_interval(secs=>i),jsonb_build_object('text','try '||i),'none',hash);
  end loop;
  r:=public.meal_social_action('ft-host','Host','agent-tries',jsonb_build_object('id',meal));
  assert jsonb_array_length(r->'tries')=20 and r->'tries'->0->'request'->>'text'='try 22';
end $$;

do $$
declare meal uuid; other uuid; d jsonb;
begin
  d:=jsonb_build_object('title','Retention','duration',90,'timeZone','UTC','times',jsonb_build_array('2001-01-01T19:00:00.000Z'),
    'selectedTime',to_char(now()-interval '1 day','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'restaurant','Cedar','restaurants',jsonb_build_array('Cedar'));
  insert into public.meal_plans(owner,details) values('ft-retain',d) returning id into meal;
  insert into public.meal_plans(owner,details) values('ft-other',d) returning id into other;
  insert into public.meal_agent_preferences(meal_id,owner,text,constraints) values(meal,'ft-retain','weekends','[{"kind":"days","days":[5,6,0]}]'),(other,'ft-other','weekends','[{"kind":"days","days":[5,6,0]}]');
  insert into public.meal_agent_tries(meal_id,request,status,options_hash) values(meal,'{}','none','hash'),(other,'{}','none','hash');
  perform public.purge_meal_scheduling_data(now(),meal);
  assert exists(select 1 from public.meal_agent_preferences where meal_id=meal),'Retain until thirty days';
  perform public.purge_meal_scheduling_data(now()+interval '31 days',meal);
  assert not exists(select 1 from public.meal_agent_preferences where meal_id=meal);
  assert not exists(select 1 from public.meal_agent_tries where meal_id=meal);
  assert exists(select 1 from public.meal_agent_tries where meal_id=other),'Targeted purge stays targeted';
  delete from public.meal_plans where id=other;
  assert not exists(select 1 from public.meal_agent_preferences where meal_id=other);
  assert not exists(select 1 from public.meal_agent_tries where meal_id=other),'Dinner cascade deletes history';
end $$;
