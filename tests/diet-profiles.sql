-- Applied after every migration by the offline PGlite runner; rolled back.
do $$
declare meal uuid; other_meal uuid; conn uuid; group_id uuid; r jsonb; d jsonb; who text; role_name text;
  shared constant jsonb:='{"tags":["vegan","nut-allergy"],"note":"DIET_PRIVATE_NOTE","consentVersion":1}';
begin
  assert public.meal_social_action('diet-guest','Guest','diet-get','{}')='{"diet":null}'::jsonb;
  assert not exists(select 1 from public.meal_diet_profiles), 'Loading never stores consent';
  r:=public.meal_social_action('diet-guest','Guest','diet-save',shared||'{"account":"diet-host"}');
  assert r->'diet'=shared-'consentVersion';
  assert exists(select 1 from public.meal_diet_profiles where account='diet-guest' and consent_version=1 and consented_at is not null);
  assert public.meal_social_action('diet-host','Host','diet-get','{"account":"diet-guest"}')='{"diet":null}'::jsonb, 'Own record only';
  foreach d in array array[
    '{"tags":["unknown"],"note":"","consentVersion":1}'::jsonb,
    '{"tags":["vegan","vegan"],"note":"","consentVersion":1}'::jsonb,
    '{"tags":[null],"note":"","consentVersion":1}'::jsonb,
    '{"tags":[],"note":"","consentVersion":2}'::jsonb,
    '{"tags":[],"note":""}'::jsonb,
    jsonb_build_object('tags','[]'::jsonb,'note',repeat('x',201),'consentVersion',1)
  ] loop
    assert public.meal_social_action('diet-guest','Guest','diet-save',d)='{"error":"unavailable"}'::jsonb;
  end loop;
  begin
    insert into public.meal_diet_profiles(account,tags,consent_version,consented_at) values('invalid',array['unknown'],1,now());
    raise exception 'Missing tags constraint';
  exception when check_violation then null; end;
  begin
    insert into public.meal_diet_profiles(account,note,consent_version,consented_at) values('invalid',repeat('x',201),1,now());
    raise exception 'Missing note constraint';
  exception when check_violation then null; end;

  d:=jsonb_build_object('title','Dinner','hostName','Host','duration',90,'timeZone','UTC','times',jsonb_build_array(to_char(now()+interval '1 day','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    'restaurants','["Cedar"]'::jsonb,'guests','[]'::jsonb,'attending','[]'::jsonb,'status','Unbooked','selectedTime','','restaurant','');
  insert into public.meal_plans(owner,details) values('diet-host',d) returning id into meal;
  insert into public.meal_plans(owner,details) values('diet-other-host',d) returning id into other_meal;
  insert into public.meal_plan_members(meal_id,account,display_name) values
    (meal,'diet-host','Host'),(meal,'diet-guest','Guest by name'),(meal,'diet-coguest','Co guest'),(meal,'diet-no-profile','No profile');
  perform public.meal_social_action('diet-host','Host','diet-save',shared);
  perform public.meal_social_action('diet-target','Target','diet-save',shared);
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('diet-host','diet-target','Host','Target','active') returning id into conn;
  insert into public.dinner_invitation_targets(meal_id,target_account,host_account,connection_id)
    values(meal,'diet-target','diet-host',conn);
  insert into public.saved_groups(owner_account,title) values('diet-group-owner','Private') returning id into group_id;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('diet-group-owner','diet-guest','Owner','Guest','active') returning id into conn;
  insert into public.saved_group_members(saved_group_id,member_account,connection_id) values(group_id,'diet-guest',conn);
  r:=public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',meal));
  assert r=jsonb_build_array(jsonb_build_object('name','Guest by name','tags',shared->'tags','note',shared->'note')),
    'Upcoming host sees joined guest by name, only three fields; owner, targets and absent profiles omitted';
  foreach who in array array['diet-guest','diet-coguest','diet-target','diet-other-host','diet-group-owner','diet-group-guest','unknown'] loop
    assert public.meal_social_action(who,'Viewer','dinner-diets',jsonb_build_object('mealId',meal))='[]'::jsonb, 'Non-owner gets neutral empty';
  end loop;
  assert public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',other_meal))='[]'::jsonb;
  assert public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',gen_random_uuid()))='[]'::jsonb;
  assert public.meal_social_action('diet-host','Host','dinner-diets','{"mealId":"bad"}')='[]'::jsonb;
  foreach who in array array['diet-host','diet-guest'] loop
    insert into public.dinner_blocks(blocker_account,blocked_account) values(who,case when who='diet-host' then 'diet-guest' else 'diet-host' end);
    assert public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',meal))='[]'::jsonb, 'Either block direction hides diet';
    delete from public.dinner_blocks where blocker_account=who;
  end loop;
  update public.meal_plans set details=d||'{"cancelled":true}' where id=meal;
  assert public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',meal))='[]'::jsonb, 'Cancelled is empty';
  update public.meal_plans set details=d||jsonb_build_object('selectedTime',now()-interval '2 hours','restaurant','Cedar') where id=meal;
  assert public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',meal))='[]'::jsonb, 'Same host after end is empty';
  update public.meal_plans set details=details||'{"restaurant":""}' where id=meal;
  assert public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',meal))='[]'::jsonb, 'Ended even without restaurant';
  update public.meal_plans set details=d||jsonb_build_object('selectedTime',now()-interval '30 minutes') where id=meal;
  assert jsonb_array_length(public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',meal)))=1, 'Still within duration is upcoming';
  update public.meal_plans set details=d where id=meal;

  -- No profile is joined into ordinary payloads or scheduling inputs.
  foreach who in array array['diet-host','diet-guest','diet-coguest'] loop
    r:=public.meal_planner_action(who,'Viewer','list','{}');
    assert r::text !~ 'DIET_PRIVATE_NOTE|nut-allergy|vegan|consent|"(diet|diets|tags|note)"', 'List has no diet data';
  end loop;
  r:=public.meal_agent_begin(meal,'diet-host');
  assert r ? 'participants', 'Test actual agent inputs, not a waiting response';
  assert r::text !~ 'DIET_PRIVATE_NOTE|nut-allergy|vegan|consent|diet-(get|save)|"(diet|tags|note)"', 'Agent has no diet data';
  assert not exists(select 1 from jsonb_array_elements(r->'participants') p where p ? 'tags' or p ? 'note' or p ? 'diet');
  r:=public.meal_planner_action('diet-host','Host','manage',jsonb_build_object('id',meal,'version',1,'details',d));
  assert r::text !~ 'DIET_PRIVATE_NOTE|nut-allergy|vegan|"(diet|tags|note)"', 'Manage has no diet data';

  -- Alias actors and legacy roster/owner aliases use the same canonical identities.
  insert into public.meal_microsoft_links(microsoft_sub,google_sub) values('diet-host-alias','diet-host'),('diet-guest-alias','diet-guest');
  update public.meal_plans set owner='microsoft:diet-host-alias' where id=meal;
  insert into public.meal_plan_members(meal_id,account,display_name) values(meal,'microsoft:diet-guest-alias','Duplicate alias');
  assert public.meal_social_action('microsoft:diet-host-alias','Host','dinner-diets',jsonb_build_object('mealId',meal))=
    jsonb_build_array(jsonb_build_object('name','Guest by name','tags',shared->'tags','note',shared->'note')), 'Canonical deduplication and owner exclusion';
  assert public.meal_social_action('microsoft:diet-guest-alias','Guest','diet-get','{}')->'diet'=shared-'consentVersion';
  perform public.meal_social_action('microsoft:diet-prelink','Guest','diet-save',shared);
  insert into public.meal_microsoft_links(microsoft_sub,google_sub) values('diet-prelink','diet-linked');
  assert exists(select 1 from public.meal_diet_profiles where account='diet-linked');
  assert not exists(select 1 from public.meal_diet_profiles where account='microsoft:diet-prelink');
  perform public.meal_social_action('diet-guest','Guest','diet-remove','{"account":"diet-host"}');
  assert not exists(select 1 from public.meal_diet_profiles where account='diet-guest'), 'Remove deletes row outright';
  assert exists(select 1 from public.meal_diet_profiles where account='diet-host'), 'Remove cannot target someone else';
  assert public.meal_social_action('diet-host','Host','dinner-diets',jsonb_build_object('mealId',meal))='[]'::jsonb;
  assert public.meal_social_action('diet-host','Host','diet-unknown','{}')='{"error":"unavailable"}'::jsonb;
  assert (select relrowsecurity from pg_class where oid='public.meal_diet_profiles'::regclass);
  foreach role_name in array array['anon','authenticated'] loop
    assert not has_table_privilege(role_name,'public.meal_diet_profiles','select,insert,update,delete');
    assert not has_function_privilege(role_name,'public.meal_social_action(text,text,text,jsonb)','execute');
    assert not has_function_privilege(role_name,'public.meal_social_before_diet_profiles(text,text,text,jsonb)','execute');
    assert not has_function_privilege(role_name,'public.meal_diet_profiles_rekey()','execute');
  end loop;
end $$;
