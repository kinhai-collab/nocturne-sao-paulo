do $$
declare who constant text:='bio-actor'; peer constant text:='bio-peer';
  dictionary constant text[]:=array['ramen','pizza','sushi','tacos','pasta','dumplings'];
  flag text; attempt uuid:=gen_random_uuid(); dinner uuid;
begin
  insert into public.taste_events(account,kind,place_name,created_at) values
    (who,'list-save','Ramen by Private Person','2025-01-05'),
    (who,'chosen','Private Sushi House','2025-01-05'),
    (who,'list-save','Never Again Pizza','2025-01-01'),
    (who,'list-remove','Never Again Pizza','2025-01-02'),
    (who,'shown','Pasta Skip','2025-01-05'),
    (who,'rsvp','Tacos Skip','2025-01-05'),
    (peer,'vote','Private Dumplings','2025-01-05');
  insert into public.meal_plans(owner,details) values(who,'{"times":[],"restaurants":[]}') returning id into dinner;
  assert public.ai_bio_tastes(who,dictionary)='{}'::text[];
  assert not public.ai_budget_reserve(who,null,attempt,'ai-bio-draft',4,10,10);
  update public.ai_feature_flags set allowed_accounts=array[who];
  assert not public.ai_bio_enabled(who);
  assert public.ai_bio_tastes(who,dictionary)='{}'::text[];
  assert public.ai_profile(who,'ai-consent-set','{"status":"granted"}')='{"ok":true}'::jsonb;
  assert public.ai_bio_tastes(who,dictionary)=array['ramen','sushi'];
  assert public.ai_bio_tastes(peer,dictionary)='{}'::text[];
  assert not public.ai_budget_reserve(who,dinner,attempt,'ai-bio-draft',4,10,10);
  assert not public.ai_budget_reserve(who,null,attempt,'ai-recommend',4,10,10);
  foreach flag in array array['ai_explanations','ai_recommend','ai_signals'] loop
    update public.ai_feature_flags set allowed_accounts='{}' where name=flag;
    assert public.ai_bio_tastes(who,dictionary)='{}'::text[];
    assert not public.ai_budget_reserve(who,null,attempt,'ai-bio-draft',4,10,10);
    update public.ai_feature_flags set allowed_accounts=array[who] where name=flag;
  end loop;
  assert public.ai_profile(who,'ai-profile-set','{"learningEnabled":false}')='{"ok":true}'::jsonb;
  assert not public.ai_budget_reserve(who,null,attempt,'ai-bio-draft',4,10,10);
  assert public.ai_bio_tastes(who,dictionary)='{}'::text[];
  assert public.ai_profile(who,'ai-profile-set','{"learningEnabled":true}')='{"ok":true}'::jsonb;
  assert public.ai_budget_reserve(who,null,attempt,'ai-bio-draft',6,10,10);
  assert not public.ai_budget_reserve(who,dinner,gen_random_uuid(),'ai-recommend',5,10,10);
  assert public.ai_budget_reserve(who,dinner,gen_random_uuid(),'ai-recommend',4,10,10);
  assert public.ai_profile(who,'ai-consent-set','{"status":"declined"}')='{"ok":true}'::jsonb;
  assert not public.ai_budget_finish(who,attempt,3,'{"status":"success","promptVersion":"food_bio.v1"}');
  assert exists(select 1 from public.ai_requests where id=attempt and skill='ai-bio-draft' and
    status='fallback' and fallback_reason='eligibility_changed' and cost_micros=3 and prompt_version='food_bio.v1');
  assert (select cost_micros=7 from public.ai_usage_daily);
  assert (select cost_micros=7 from public.ai_usage_monthly);
  assert public.ai_profile(who,'ai-consent-set','{"status":"granted"}')='{"ok":true}'::jsonb;
  insert into public.ai_requests(account,skill,status,budget_day)
    select who,'ai-recommend','success',(now() at time zone 'UTC')::date from generate_series(1,28);
  assert not public.ai_budget_reserve(who,null,gen_random_uuid(),'ai-bio-draft',1,10,10),
    'The bio and suggestions share the same thirty-call account limit';
end $$;
