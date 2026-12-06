do $$
declare
  alice constant text:='profile-a'; bob constant text:='profile-b'; ms constant text:='profile-ms';
  alias constant text:='microsoft:profile-ms'; c uuid; pending uuid; removed uuid;
  r jsonb; key1 text; key2 text; staged text; changed text; own_color int; paths text[];
  rpc constant text:='public.meal_profile_action(text,text,text,jsonb,text)';
begin
  assert (select not public and file_size_limit=153600 and allowed_mime_types=array['image/webp','image/jpeg']
    from storage.buckets where id='avatars');
  assert exists(select 1 from pg_policies where schemaname='storage' and tablename='objects' and
    policyname='enkai_avatars_server_only' and permissive='RESTRICTIVE');
  assert not has_function_privilege('anon',rpc,'execute') and not has_function_privilege('authenticated',rpc,'execute');
  assert not has_function_privilege('anon','public.meal_avatar_cleanup(text,text[])','execute');
  assert not has_function_privilege('authenticated','public.meal_profile_projection(text,text,text)','execute');
  assert not has_table_privilege('anon','public.meal_profiles','select') and not has_table_privilege('authenticated','public.meal_avatar_files','insert');
  assert has_function_privilege('service_role',rpc,'execute');
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state) values
    (alice,bob,'Alice Cook','Bob','active') returning id into c;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state) values
    (alice,'profile-c','Alice Cook','C','pending') returning id into pending;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state) values
    (alice,'profile-d','Alice Cook','D','removed') returning id into removed;
  insert into public.meal_remembered_sessions(token_hash,account,display_name,microsoft)
    values('profile-session',alice,'Alice',false),('wrong-session',bob,'Bob',false);
  set local role service_role;
  r:=public.meal_profile_action(alice,'Alice Cook','get','{}','profile-session')->'profile';
  assert r @> '{"showBio":false,"gravatarEnabled":false,"bio":"","path":null,"gravatarHash":null,"preferredSource":"initials"}';
  own_color:=(r->>'colorIndex')::int;
  assert public.meal_profile_action(alice,'Alice','provider','{"url":null}') ? 'error';
  perform public.meal_profile_action(alice,'Alice','provider',jsonb_build_object('url','https://lh3.googleusercontent.com/avatar','hash',repeat('a',64)),'profile-session');
  perform public.meal_profile_action(alice,'Alice','provider','{"url":null}','profile-session');
  r:=public.meal_profile_action(alice,'Alice','get','{}')->'profile';
  assert r->>'provider' is null and r->>'gravatarReady'='true';
  perform public.meal_profile_action(alice,'Alice','provider','{"url":"https://lh3.googleusercontent.com/avatar"}','profile-session');
  r:=public.meal_profile_action(alice,'Alice','save','{"bio":"Handwritten","showBio":true}','wrong-session');
  assert r ? 'error';
  r:=public.meal_profile_action(alice,'Alice','save','{"bio":"Handwritten"}','profile-session')->'profile';
  assert r @> '{"bio":"Handwritten","showBio":false,"gravatarHash":null,"gravatarReady":true,"preferredSource":"provider"}';
  r:=public.meal_profile_action(bob,'Bob','connection',jsonb_build_object('ids',jsonb_build_array(c)))->'profile';
  assert r @> '{"name":"Alice Cook","bio":"","gravatarHash":null}' and (r->>'colorIndex')::int=own_color;
  assert not(r ?| array['showBio','gravatarEnabled','gravatarReady','account']);
  perform public.meal_profile_action(alice,'Alice','save','{"showBio":true,"gravatarEnabled":true}');
  r:=public.meal_profile_action(bob,'Bob','list',jsonb_build_object('ids',jsonb_build_array(c,pending,removed)))->'profiles';
  assert (select count(*)=1 from jsonb_object_keys(r)) and r->c::text->>'bio'='Handwritten' and r->c::text->>'gravatarHash'=repeat('a',64);
  perform public.meal_profile_action(alice,'Alice','provider','{"url":null}','profile-session');
  assert public.meal_profile_action(bob,'Bob','connection',jsonb_build_object('ids',jsonb_build_array(c)))->'profile'->>'preferredSource'='gravatar';
  perform public.meal_profile_action(alice,'Alice','provider','{"url":"https://lh3.googleusercontent.com/avatar"}','profile-session');
  assert public.meal_profile_action('stranger','X','connection',jsonb_build_object('ids',jsonb_build_array(c))) ? 'error';
  assert public.meal_profile_action('profile-c','X','connection',jsonb_build_object('ids',jsonb_build_array(pending))) ? 'error';
  assert public.meal_profile_action('profile-d','X','connection',jsonb_build_object('ids',jsonb_build_array(removed))) ? 'error';
  reset role;
  insert into public.dinner_blocks(blocker_account,blocked_account) values(alice,bob);
  assert public.meal_profile_action(bob,'Bob','connection',jsonb_build_object('ids',jsonb_build_array(c))) ? 'error';
  assert public.meal_profile_action(alice,'Alice','list',jsonb_build_object('ids',jsonb_build_array(c)))='{"profiles":{}}';
  delete from public.dinner_blocks where blocker_account=alice;
  begin
    perform public.meal_profile_action(alice,'Alice','save',jsonb_build_object('bio',repeat('a',281)));
    assert false,'Reject oversized bio';
  exception when check_violation then null; end;
  perform public.meal_profile_action(alice,'Alice','save','{"bio":"","gravatarEnabled":false,"showBio":false}');
  r:=public.meal_profile_action(alice,'Alice','get','{}')->'profile';
  assert r @> '{"bio":"","gravatarHash":null,"showBio":false}';

  key1:=public.meal_profile_action(alice,'Alice','reserve','{"mime":"image/webp"}')->>'path';
  assert key1 ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.webp$' and strpos(key1,alice)=0;
  assert public.meal_profile_action(bob,'Bob','publish',jsonb_build_object('path',key1)) ? 'error';
  assert public.meal_profile_action(alice,'Alice','get','{}')->'profile'->>'path' is null;
  assert public.meal_profile_action(alice,'Alice','publish',jsonb_build_object('path',key1))->'profile'->>'path'=key1;
  assert not(key1=any(public.meal_avatar_cleanup(key1))), 'A lost publish acknowledgement cannot delete an active upload';
  key2:=public.meal_profile_action(alice,'Alice','reserve','{"mime":"image/jpeg"}')->>'path';
  assert split_part(key1,'/',1)=split_part(key2,'/',1) and key1<>key2;
  r:=public.meal_profile_action(alice,'Alice','publish',jsonb_build_object('path',key2));
  assert r->'avatarCleanup'=jsonb_build_array(key1) and r->'profile'->>'path'=key2 and r->'profile'->>'preferredSource'='upload';
  assert key1=any(public.meal_avatar_cleanup()) and not(key2=any(public.meal_avatar_cleanup()));
  perform public.meal_avatar_cleanup(null,array[key1]);
  assert not exists(select 1 from public.meal_avatar_files where path=key1);
  staged:=public.meal_profile_action(alice,'Alice','reserve','{"mime":"image/webp"}')->>'path';
  update public.meal_avatar_files set expires_at=now()-interval '1 second' where path=staged;
  assert staged=any(public.meal_avatar_cleanup()) and public.meal_profile_action(alice,'Alice','publish',jsonb_build_object('path',staged)) ? 'error';
  perform public.meal_avatar_cleanup(null,array[staged]);
  r:=public.meal_profile_action(alice,'Alice','remove','{}');
  assert r->'profile'->>'path' is null and r->'profile'->>'provider' like 'https:%' and r->'avatarCleanup'=jsonb_build_array(key2);
  -- Simulate a temporary Storage failure; deletion must pick this version up again.

  -- Merge two profiles, preserving an explicit clear and private settings.
  perform public.meal_profile_action(alias,'MS','save','{"bio":"Older alias bio","showBio":true,"gravatarEnabled":true}');
  changed:=public.meal_profile_action(alias,'MS','reserve','{"mime":"image/webp"}')->>'path';
  perform public.meal_profile_action(alias,'MS','publish',jsonb_build_object('path',changed));
  insert into public.meal_microsoft_links values(ms,alice);
  assert public.meal_profile_action(alice,'','provider',jsonb_build_object('url',null,'linkedMicrosoft',ms))='{"ok":true}';
  assert public.meal_profile_action(bob,'','provider',jsonb_build_object('url',null,'linkedMicrosoft',ms)) ? 'error';
  r:=public.meal_profile_action(alias,'MS','get','{}')->'profile';
  assert r @> '{"bio":"","showBio":false,"gravatarEnabled":false}' and r->>'path'=changed;
  assert not exists(select 1 from public.meal_profiles where account=alias);
  staged:=public.meal_profile_action(alias,'MS','reserve','{"mime":"image/jpeg"}')->>'path';
  assert public.meal_delete_account(ms,true,'wrong-session') ? 'error';
  assert exists(select 1 from public.meal_profiles where account=alice);
  r:=public.meal_delete_account(ms,true);
  assert r @> '{"ok":true}' and r->'avatarCleanup' @> jsonb_build_array(changed,staged,key2);
  assert public.meal_profile_action(alice,'','provider','{"url":null}','profile-session') ? 'error';
  assert public.meal_profile_action(alice,'','provider',jsonb_build_object('url',null,'linkedMicrosoft',ms)) ? 'error';
  assert not exists(select 1 from public.meal_profiles where account in(alice,alias));
  assert not exists(select 1 from public.meal_avatar_files where owner_account in(alice,alias));
  assert public.meal_profile_action(alice,'Alice','publish',jsonb_build_object('path',staged),'profile-session') ? 'error';
  perform public.meal_avatar_cleanup(null,array[changed,staged]);
  assert not exists(select 1 from public.meal_avatar_files where path=changed);
  -- Keep interrupted upload keys unowned until the upload lease expires. If a
  -- late Storage write finishes after deletion, the retry sweep still erases it.
  assert exists(select 1 from public.meal_avatar_files where path=staged and owner_account is null);
  update public.meal_avatar_files set expires_at=now() where path=staged;
  assert staged=any(public.meal_avatar_cleanup());
  perform public.meal_avatar_cleanup(null,array[staged,key2]);
end $$;

-- Exercise the worker wake-up predicate with no other activity. A future
-- staging lease must survive while expired uploads and retired blobs wake it.
do $$
declare key text:=gen_random_uuid()::text||'/'||gen_random_uuid()::text||'.webp'; meal uuid;
begin
  assert not public.meal_worker_due();
  assert not has_function_privilege('anon','public.meal_worker_due()','execute');
  insert into public.meal_avatar_files values(key,'pending-owner',now()+interval '10 minutes');
  assert not public.meal_worker_due();
  update public.meal_avatar_files set expires_at=now()-interval '1 second' where path=key;
  assert public.meal_worker_due();
  perform public.meal_avatar_cleanup();
  assert public.meal_worker_due(), 'Due retired key remains scheduled until Storage confirms erasure';
  perform public.meal_avatar_cleanup(null,array[key]);
  assert not public.meal_worker_due();
  insert into public.meal_plans(owner,details) values('worker-test','{}') returning id into meal;
  insert into public.meal_calendar_jobs(meal_id) values(meal);
  assert public.meal_worker_due();
  update public.meal_calendar_jobs set leased_until=now()+interval '10 minutes' where meal_id=meal;
  assert not public.meal_worker_due();
end $$;
