-- All identities, option names and provider metadata are synthetic. The harness
-- wraps this fixture in a transaction and rolls back every change.
do $$
declare f record; rel text; guest constant text:='ai-guest'; host constant text:='ai-host';
  outsider constant text:='ai-stranger'; unavailable constant jsonb:='{"error":"unavailable"}';
  meal uuid; ctx jsonb; d jsonb; card jsonb:='[{"name":"Bistro","placeId":"bistro-id"}]';
  prior jsonb; after_calls jsonb; lid uuid; other_list uuid; event_id uuid; attempt uuid:=gen_random_uuid();
begin
  foreach rel in array array['ai_feature_flags','ai_consent','ai_profile_settings','taste_events','ai_requests',
      'ai_usage_daily','ai_usage_monthly','ai_explanation_cache','ai_recommendations'] loop
    assert (select relrowsecurity from pg_class where oid=('public.'||rel)::regclass),rel||' missing RLS';
    assert not has_table_privilege('anon','public.'||rel,'SELECT,INSERT,UPDATE,DELETE');
    assert not has_table_privilege('authenticated','public.'||rel,'SELECT,INSERT,UPDATE,DELETE');
    assert has_table_privilege('service_role','public.'||rel,'SELECT');
  end loop;
  assert not has_table_privilege('service_role','public.taste_events','UPDATE');
  for f in select p.oid::regprocedure as fn from pg_proc p where p.pronamespace='public'::regnamespace
    and (left(p.proname,3)='ai_' or p.proname in ('meal_social_before_ai_signals','meal_delete_account_before_ai')) loop
    assert not has_function_privilege('anon',f.fn,'execute');
    assert not has_function_privilege('authenticated',f.fn,'execute');
    assert has_function_privilege('service_role',f.fn,'execute');
  end loop;
  assert public.ai_state(host)='{"flags":{"ai_signals":false,"ai_recommend":false,"ai_group_summary":false,"ai_explanations":false},"learningEnabled":true,"consent":null}'::jsonb;
  assert public.ai_context(host,gen_random_uuid())=unavailable;
  assert public.ai_profile(host,'ai-profile-get','{}')=unavailable;
  assert not public.ai_signal(host,'list-save',null,'Flag off','pid');
  update public.ai_feature_flags set allowed_accounts=array[host,guest];
  assert not public.ai_flag(outsider,'ai_signals') and public.ai_flag(host,'ai_signals');
  assert not public.ai_flag('deleted:abc','ai_signals');
  d:='{"location":"Test city","timeZone":"UTC","duration":90,"times":["2099-12-11T19:00:00Z"],
    "restaurants":["Bistro","Cafe"],"venues":[{"name":"Bistro","placeId":"bistro-id","internal":"private-venue"}],
    "title":"private-title","selectedTime":"","restaurant":"","guests":["private-guest"]}';
  insert into public.meal_plans(owner,details) values(host,d) returning id into meal;
  insert into public.meal_plan_members values(meal,guest,'private-person','{"restaurants":["Cafe","removed-name"],"times":["private-calendar-time"]}'),
    (meal,'peer','private-peer','{"restaurants":["Bistro"],"times":["private-peer-time"]}');
  insert into public.meal_restaurant_suggestions values(meal,guest);
  insert into public.meal_agent_results(meal_id,status,options_hash,proposed_time,computed_at)
    values(meal,'works',public.meal_agent_options_hash(d),'2099-12-11T19:00:00Z',now())
    on conflict(meal_id) do update set status=excluded.status,options_hash=excluded.options_hash,
      proposed_time=excluded.proposed_time,computed_at=excluded.computed_at;
  insert into public.meal_place_lists(owner_account,name) values(host,'Patios') returning id into lid;
  insert into public.meal_place_list_items(list_id,name,note,position) values(lid,'Oaktree','private-note',0);
  insert into public.meal_place_lists(owner_account,name) values(outsider,'private-list') returning id into other_list;
  insert into public.meal_place_list_items(list_id,name,position) values(other_list,'private-restaurant',0);
  insert into public.dinner_notifications(recipient,kind,snapshot,dedupe_key) values(host,'suggestions','{}','ai-fixture');
  insert into public.dining_ballots(poll_id,google_sub,name,email,choices) values('fixture','subject','private-ballot','fixture@example.test',array['option']);
  select jsonb_build_array((select jsonb_agg(to_jsonb(t)) from public.meal_plans t),
    (select jsonb_agg(to_jsonb(t)) from public.meal_plan_members t),
    (select jsonb_agg(to_jsonb(t)) from public.dinner_notifications t),
    (select jsonb_agg(to_jsonb(t)) from public.dining_ballots t)) into prior;
  assert public.ai_context(outsider,meal)=unavailable;
  update public.ai_feature_flags set allowed_accounts=allowed_accounts||array[outsider];
  assert public.ai_context(outsider,meal)=unavailable, 'Enabled stranger has no dinner projection';
  set local role service_role;
  assert public.ai_signals_append(guest,meal,'[{"kind":"vote","name":"Cafe","placeId":"forged-id"},
    {"kind":"vote","name":"Bistro"},{"kind":"chosen","name":"Bistro"}]');
  assert not public.ai_signal(guest,'vote',meal,'Bistro','bistro-id');
  assert not public.ai_signal(guest,'rsvp',meal,null,null);
  assert public.ai_signal(guest,'suggest',meal,'Cafe',null);
  assert not public.ai_signal(outsider,'vote',meal,'Cafe',null);
  ctx:=public.ai_context(host,meal);
  assert ctx->'dinner'='[{"name":"Bistro","placeId":"bistro-id"},{"name":"Cafe"}]'::jsonb;
  assert ctx->'votes'='[{"name":"Bistro","count":1},{"name":"Cafe","count":1}]'::jsonb;
  assert ctx->'ownVotes'='[]'::jsonb, 'Collective tallies already include the host ballot';
  assert ctx->'lists'='[{"name":"Oaktree","listName":"Patios"}]'::jsonb;
  assert ctx->'suggestions'='[]'::jsonb and ctx->'signals'='[]'::jsonb, 'No guest history in the host projection';
  assert ctx->>'matcherSummary'=to_char('2099-12-11'::date,'Dy Mon FMDD')||', 7:00 PM works for the group';
  assert ctx::text !~ 'private-|19:00:00|@|forged-';
  ctx:=public.ai_context(guest,meal);
  assert ctx->'votes'='[]'::jsonb and ctx->'lists'='[]'::jsonb and not(ctx ? 'matcherSummary');
  assert ctx->'ownVotes'='["Cafe"]'::jsonb, 'Only the guest''s own still-visible choice';
  assert ctx->'suggestions'='[{"name":"Cafe"}]'::jsonb and jsonb_array_length(ctx->'signals')=2;
  assert ctx::text !~ 'private-|forged-|19:00:00|removed-name';
  assert public.ai_cards(host,meal,'shown',card);
  assert not public.ai_cards(guest,meal,'dismissed',card), 'Cannot dismiss another person''s impression';
  assert not public.ai_cards(host,meal,'chosen',card), 'The host has not saved this restaurant';
  assert not public.ai_cards(host,meal,'shown','[{"name":"Cafe"},{"name":"invented"}]'), 'All cards must be visible';
  assert public.ai_cards(host,meal,'dismissed',card);
  assert public.ai_cards(host,meal,'dismissed',card), 'Feedback replay is idempotent';
  assert not public.ai_cards(outsider,meal,'shown',card);
  ctx:=public.ai_profile(host,'ai-profile-get','{}');
  assert jsonb_array_length(ctx->'items')=2;
  assert (ctx->'items'->0) ?& array['createdAt','name','id','kind','mealId'];
  event_id:=(ctx->'items'->0->>'id')::uuid;
  assert public.ai_profile(guest,'ai-profile-remove',jsonb_build_object('id',event_id))=unavailable;
  assert public.ai_profile(guest,'ai-profile-clear',jsonb_build_object('account',host))=unavailable;
  assert public.ai_profile(guest,'ai-profile-set','{"learningEnabled":false}')='{"ok":true}'::jsonb;
  assert not public.ai_signal(guest,'vote',meal,'Cafe',null);
  assert public.ai_context(guest,meal) @> '{"suggestions":[],"signals":[]}'::jsonb;
  assert (public.ai_profile(guest,'ai-profile-get','{}')->>'learningEnabled')::boolean=false;
  assert public.ai_profile(guest,'ai-profile-clear','{}')='{"ok":true}'::jsonb;
  assert public.ai_profile(host,'ai-profile-remove',jsonb_build_object('id',event_id))='{"ok":true}'::jsonb;
  assert jsonb_array_length(public.ai_profile(host,'ai-profile-get','{}')->'items')=1;
  assert public.ai_profile(host,'ai-consent-set','{"status":"granted"}')='{"ok":true}'::jsonb;
  assert public.ai_budget_reserve(host,meal,attempt,'ai-recommend',2,100,100);
  assert public.ai_budget_finish(host,attempt,0,'{"status":"success","tokensIn":0,"tokensOut":0}');
  assert public.ai_log(host,meal,'{"skill":"ai-recommend","status":"fallback","fallbackReason":"input_guard"}');
  perform public.ai_cache_put(host,repeat('c',64),'{"options":[]}');
  assert public.ai_cache_get(host,repeat('c',64))='{"options":[]}'::jsonb;
  reset role;
  select jsonb_build_array((select jsonb_agg(to_jsonb(t)) from public.meal_plans t),
    (select jsonb_agg(to_jsonb(t)) from public.meal_plan_members t),
    (select jsonb_agg(to_jsonb(t)) from public.dinner_notifications t),
    (select jsonb_agg(to_jsonb(t)) from public.dining_ballots t)) into after_calls;
  assert prior=after_calls,'AI RPCs changed dinner, membership, notifications or ballots';
  update public.meal_plans set details=details||'{"restaurant":"Bistro","selectedTime":"2099-12-11T19:00:00Z"}' where id=meal;
  assert public.ai_cards(host,meal,'chosen',card);
  assert public.ai_cards(host,meal,'chosen',card);
  assert (select count(*)=1 from public.taste_events where account=host and kind='chosen');
  assert (public.ai_context(host,meal)->'votes')='[]'::jsonb,'Finalized restaurant hides tallies';
  assert public.ai_profile(guest,'ai-profile-set','{"learningEnabled":true}')='{"ok":true}'::jsonb;
  update public.meal_plan_members set response=response||'{"attendance":"declined"}' where meal_id=meal and account=guest;
  assert public.ai_signals_append(guest,meal,'[{"kind":"rsvp","name":"forged-place","attendance":"declined"}]');
  assert (select place_name='Bistro' and place_id='bistro-id' and to_jsonb(e)::text !~ 'declined|forged-place' from public.taste_events e
    where account=guest and kind='rsvp');
end $$;

do $$
declare owner_id constant text:='ai-budget'; attempt uuid:=gen_random_uuid(); h text:=repeat('a',64); k integer; meal uuid;
  today date:=(now() at time zone 'UTC')::date; month_start date:=date_trunc('month',today)::date;
  meta jsonb:='{"status":"success","schemaVersion":"v1","promptVersion":"explain.v1","model":"mock","latencyMs":22,
    "tokensIn":20,"tokensOut":9,"prompt":"private-prompt","response":"private-response","key":"private-key"}';
begin
  update public.ai_feature_flags set allowed_accounts=array[owner_id];
  insert into public.meal_plans(owner,details) values(owner_id,'{"times":[],"restaurants":[]}') returning id into meal;
  assert not public.ai_budget_reserve(owner_id,meal,attempt,'ai-recommend',10,100,100);
  assert public.ai_profile(owner_id,'ai-consent-set','{"status":"declined"}')='{"ok":true}'::jsonb;
  assert not public.ai_budget_reserve(owner_id,meal,attempt,'ai-recommend',10,100,100);
  assert public.ai_profile(owner_id,'ai-consent-set','{"status":"granted"}')='{"ok":true}'::jsonb;
  update public.ai_feature_flags set allowed_accounts='{}' where name='ai_explanations';
  assert not public.ai_budget_reserve(owner_id,meal,attempt,'ai-recommend',10,100,100);
  update public.ai_feature_flags set allowed_accounts=array[owner_id] where name='ai_explanations';
  assert public.ai_budget_reserve(owner_id,meal,attempt,'ai-recommend',70,100,110);
  assert not public.ai_budget_reserve(owner_id,meal,attempt,'ai-recommend',10,100,110),'Reservation IDs cannot be replayed';
  assert not public.ai_budget_reserve(owner_id,meal,gen_random_uuid(),'ai-recommend',31,100,1000),'Daily cap';
  assert not public.ai_budget_reserve(owner_id,meal,gen_random_uuid(),'ai-recommend',41,1000,110),'Monthly cap';
  assert not public.ai_budget_finish('other',attempt,0,meta);
  assert public.ai_budget_finish(owner_id,attempt,50,meta);
  assert not public.ai_budget_finish(owner_id,attempt,0,meta);
  assert (select cost_micros=50 from public.ai_usage_daily where day=today);
  assert (select cost_micros=50 from public.ai_usage_monthly where month=month_start);
  assert (select tokens_in=20 and tokens_out=9 and latency_ms=22 and cost_micros=50 and model='mock'
    and schema_version='v1' and prompt_version='explain.v1' and to_jsonb(r)::text !~ 'private-' from public.ai_requests r where id=attempt);
  attempt:=gen_random_uuid();
  assert public.ai_budget_reserve(owner_id,meal,attempt,'ai-recommend',10,90,100);
  assert public.ai_budget_finish(owner_id,attempt,500,meta);
  assert (select cost_micros=90 from public.ai_usage_daily where day=today);
  assert (select cost_micros=90 from public.ai_usage_monthly where month=month_start);
  assert public.ai_log(owner_id,meal,meta||'{"skill":"ai-recommend","status":"fallback","fallbackReason":"no_key"}');
  assert (select bool_and(to_jsonb(r)::text !~ 'private-') from public.ai_requests r where account=owner_id);
  perform public.ai_cache_put(owner_id,h,'{"options":[]}');
  assert public.ai_cache_get(owner_id,h)='{"options":[]}'::jsonb;
  assert public.ai_cache_get('other',h) is null;
  perform public.ai_cache_put('other',h,'{"other":true}');
  assert public.ai_cache_get(owner_id,h)='{"options":[]}'::jsonb;
  assert public.ai_profile(owner_id,'ai-consent-set','{"status":"declined"}')='{"ok":true}'::jsonb;
  assert public.ai_cache_get(owner_id,h) is null;
  perform public.ai_cache_put(owner_id,h,'{"declined":true}');
  assert public.ai_profile(owner_id,'ai-consent-set','{"status":"granted"}')='{"ok":true}'::jsonb;
  assert public.ai_cache_get(owner_id,h)='{"options":[]}'::jsonb;
  update public.ai_explanation_cache set created_at=now()-interval '7 days' where input_hash=h;
  assert public.ai_cache_get(owner_id,h) is null;
  perform public.ai_cache_put(owner_id,repeat('b',64),'{"options":[]}');
  assert not exists(select 1 from public.ai_explanation_cache where input_hash=h);
  for k in 3..30 loop assert public.ai_budget_reserve(owner_id,meal,gen_random_uuid(),'ai-recommend',0,100,100); end loop;
  assert not public.ai_budget_reserve(owner_id,meal,gen_random_uuid(),'ai-recommend',0,100,100),'30 attempts per account per UTC day';
end $$;

do $$
declare who constant text:='list-observer'; alias constant text:='microsoft:ai-linked'; canonical constant text:='canonical-ai';
  lid uuid; item_id uuid; import_data jsonb; result jsonb; k integer; expected integer; meal uuid;
begin
  update public.ai_feature_flags set allowed_accounts=array[who,alias,canonical];
  result:=public.meal_social_action(who,'Name','list-create','{"name":"Patios"}'); lid:=(result->>'id')::uuid;
  result:=public.meal_social_action(who,'Name','list-save',jsonb_build_object('id',lid,'version',1,'guideHeart',true,
    'place','{"name":"Fir","placeId":"fir","note":"private diet note","location":"private address"}'::jsonb));
  item_id:=(result->'lists'->0->'places'->0->>'id')::uuid;
  assert item_id is not null;
  assert (select count(*)=1 and bool_and(kind='guide-heart' and place_name='Fir' and place_id='fir' and meal_id is null
      and to_jsonb(e)::text !~ 'private') from public.taste_events e where account=who);
  assert public.meal_social_action(who,'Name','list-remove',jsonb_build_object('id',lid,'version',1,'itemId',item_id)) ? 'error';
  result:=public.meal_social_action(who,'Name','list-remove',jsonb_build_object('id',lid,'version',2,'itemId',item_id));
  assert not(result ? 'error');
  assert (select count(*)=1 from public.taste_events where account=who and kind='list-remove' and place_name='Fir' and place_id='fir');
  import_data:=jsonb_build_object('importId',gen_random_uuid(),'versions',jsonb_build_array(jsonb_build_object('id',lid,'version',3)),
    'lists','[{"name":"Patios","places":[{"name":"Spruce","placeId":"spruce","note":"private note"}]}]'::jsonb);
  for k in 1..2 loop
    result:=public.meal_social_action(who,'Name','lists-import',import_data);
    assert not(result ? 'error') and result->>'moved'='1';
  end loop;
  assert (select count(*)=1 from public.taste_events where account=who and kind='list-save' and place_name='Spruce');
  -- Inject an observer-only failure. The validated original save commits and
  -- returns its normal projection, and the failed observation adds no event.
  alter table public.taste_events add constraint ai_fixture_failure check(place_name<>'New place');
  result:=public.meal_social_action(who,'Name','list-save',jsonb_build_object('id',lid,'version',4,'place','{"name":"New place"}'::jsonb));
  assert not(result ? 'error') and result->'lists'->0->'places' @> '[{"name":"New place"}]'::jsonb;
  assert not exists(select 1 from public.taste_events where place_name='New place');
  alter table public.taste_events drop constraint ai_fixture_failure;
  assert public.ai_profile(who,'ai-profile-set','{"learningEnabled":false}')='{"ok":true}'::jsonb;
  result:=public.meal_social_action(who,'Name','list-save',jsonb_build_object('id',lid,'version',5,'place','{"name":"Off place"}'::jsonb));
  assert not(result ? 'error') and not exists(select 1 from public.taste_events where place_name='Off place');
  -- Verify a signed-in provider link preserves data on the canonical account,
  -- prefers declined/disabled choices and deletes only the verified identities.
  assert public.ai_profile(alias,'ai-consent-set','{"status":"declined"}')='{"ok":true}'::jsonb;
  assert public.ai_profile(canonical,'ai-consent-set','{"status":"granted"}')='{"ok":true}'::jsonb;
  assert public.ai_signal(alias,'list-save',null,'Before link','before-link');
  assert public.ai_profile(alias,'ai-profile-set','{"learningEnabled":false}')='{"ok":true}'::jsonb;
  insert into public.meal_plans(owner,details) values(alias,'{"times":[],"restaurants":["Cafe"]}') returning id into meal;
  assert public.ai_log(alias,meal,'{"skill":"ai-recommend","status":"fallback","fallbackReason":"declined"}');
  assert public.ai_cards(alias,meal,'shown','[{"name":"Cafe"}]');
  insert into public.meal_microsoft_links(microsoft_sub,google_sub) values('ai-linked',canonical);
  assert public.ai_state(alias)->>'consent'='declined';
  assert public.ai_profile(alias,'ai-profile-get','{}')->'items'=public.ai_profile(canonical,'ai-profile-get','{}')->'items';
  assert not public.ai_learning(canonical);
  assert not exists(select 1 from public.taste_events where account=alias);
  assert (select count(*)=1 from public.taste_events where account=canonical and place_name='Before link');
  assert (select count(*)=1 from public.ai_requests where account=canonical);
  assert (select count(*)=1 from public.ai_recommendations where account=canonical);
  assert public.meal_delete_account('ai-linked',true,'foreign-session') ? 'error';
  assert (select count(*)=1 from public.ai_profile_settings where account=canonical);
  select count(*) into expected from public.taste_events where account=who;
  assert public.meal_delete_account('ai-linked',true)='{"ok":true}'::jsonb;
  assert not exists(select 1 from public.ai_consent where account in(alias,canonical));
  assert not exists(select 1 from public.ai_profile_settings where account in(alias,canonical));
  assert not exists(select 1 from public.taste_events where account in(alias,canonical));
  assert not exists(select 1 from public.ai_requests where account in(alias,canonical));
  assert not exists(select 1 from public.ai_recommendations where account in(alias,canonical));
  assert not exists(select 1 from public.ai_feature_flags where allowed_accounts && array[alias,canonical]);
  assert (select count(*)=expected from public.taste_events where account=who);
end $$;

-- A sign-in and recommendation began before erasure. Later RPCs see the
-- current membership/session even when every capability is enabled globally.
do $$
declare who constant text:='erased-ai'; old_meal uuid; peer_meal uuid; attempt uuid:=gen_random_uuid();
  unavailable constant jsonb:='{"error":"unavailable"}'; other constant text:='remaining-ai';
  fallback constant jsonb:='{"skill":"ai-recommend","status":"fallback","fallbackReason":"configuration"}';
  hit constant jsonb:='{"skill":"ai-recommend","status":"cache_hit"}';
begin
  update public.ai_feature_flags set enabled=true;
  insert into public.meal_microsoft_links(microsoft_sub,google_sub) values('erased-ai-ms',who);
  insert into public.meal_remembered_sessions(token_hash,account,microsoft,display_name,expires_at) values
    ('old-digest','erased-ai-ms',true,'One',now()+interval '1 day'),('expired-digest',who,false,'Two',now()-interval '1 day'),
    ('other-digest',other,false,'Three',now()+interval '1 day');
  insert into public.meal_plans(owner,details) values(who,'{"times":[],"restaurants":["Cafe"]}') returning id into old_meal;
  insert into public.meal_plans(owner,details) values(other,'{"times":[],"restaurants":["Cafe"]}') returning id into peer_meal;
  insert into public.meal_plan_members(meal_id,account,display_name,response) values(peer_meal,who,'One','{"restaurants":["Cafe"]}');
  assert public.ai_profile(who,'ai-consent-set','{"status":"granted"}','other-digest')=unavailable;
  assert public.ai_profile(who,'ai-profile-set','{"learningEnabled":false}','expired-digest')=unavailable;
  assert public.ai_profile(who,'ai-consent-set','{"status":"granted"}','old-digest')='{"ok":true}'::jsonb;
  assert public.ai_profile(who,'ai-profile-set','{"learningEnabled":true}','old-digest')='{"ok":true}'::jsonb;
  assert public.ai_log(who,old_meal,hit);
  assert public.ai_budget_reserve(who,peer_meal,attempt,'ai-recommend',1,1000,1000);
  assert public.ai_cards(who,old_meal,'shown','[{"name":"Cafe"}]');
  assert public.meal_delete_account('erased-ai-ms',true,'old-digest')='{"ok":true}'::jsonb;
  assert public.ai_profile(who,'ai-consent-set','{"status":"granted"}','old-digest')=unavailable;
  assert public.ai_profile(who,'ai-profile-set','{"learningEnabled":true}','old-digest')=unavailable;
  assert not exists(select 1 from public.ai_consent where account=who);
  assert not exists(select 1 from public.ai_profile_settings where account=who);
  assert not public.ai_log(who,old_meal,hit) and not public.ai_log(who,peer_meal,fallback);
  assert not public.ai_cards(who,old_meal,'shown','[{"name":"Cafe"}]');
  assert not public.ai_cards(who,peer_meal,'dismissed','[{"name":"Cafe"}]');
  assert not public.ai_signals_append(who,peer_meal,'[{"kind":"vote","name":"Cafe"}]');
  assert not public.ai_budget_finish(who,attempt,1,'{"status":"success"}');
  -- Fresh sign-in and fresh consent do not grant access to the old meals.
  assert public.ai_profile(who,'ai-consent-set','{"status":"granted"}')='{"ok":true}'::jsonb;
  assert not public.ai_budget_reserve(who,old_meal,gen_random_uuid(),'ai-recommend',1,1000,1000);
  assert not public.ai_budget_reserve(who,peer_meal,gen_random_uuid(),'ai-recommend',1,1000,1000);
  assert not exists(select 1 from public.ai_requests where account=who);
  assert not exists(select 1 from public.taste_events where account=who);
  assert not exists(select 1 from public.ai_recommendations where account=who);
end $$;
