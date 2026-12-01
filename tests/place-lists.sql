-- Transactional owner, alias, import, concurrency and capacity regressions.
do $$
declare r jsonb; before_lists jsonb; lid uuid; other uuid; item uuid; dest uuid; version integer;
  token uuid:=gen_random_uuid(); alias_token uuid:=gen_random_uuid(); meal uuid; invitation uuid; conn uuid; group_id uuid;
  who text; role_name text; table_name text; fn text; n integer;
  unavailable constant jsonb:='{"error":"unavailable"}';
begin
  r:=public.meal_social_action('places-owner','Owner','list-create','{"name":"Patios"}'); lid:=(r->>'id')::uuid;
  assert lid is not null and r->>'account'='places-owner';
  assert (r->'lists'->0->>'version')::integer=1;
  assert not(r::text like '%owner_account%');
  r:=public.meal_social_action('places-owner','Owner','list-save',jsonb_build_object('id',lid,'version',1,
    'place',jsonb_build_object('name','Cedar','location','Toronto','note','Existing note','placeId','cedar')));
  item:=(r->'lists'->0->'places'->0->>'id')::uuid;
  assert r->'lists'->0->'places'->0->>'note'='Existing note';
  assert (r->'lists'->0->>'version')::integer=2;
  assert r->'lists'->0->'places'->0 ?& array['createdAt','updatedAt','position'];
  before_lists:=r->'lists';
  -- Being in the owner's dinner or private group grants no list authority.
  r:=public.meal_planner_action('places-owner','Owner','create','{"details":{"title":"Dinner","times":[],"restaurants":[],"guests":[],"attending":[],"duration":90,"status":"Unbooked"}}');
  meal:=(r->>'id')::uuid; select invite into invitation from public.meal_plans where id=meal;
  perform public.meal_planner_action('places-guest','Guest','join',jsonb_build_object('invite',invitation));
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('places-member','places-owner','Member','Owner','active') returning id into conn;
  insert into public.saved_groups(owner_account,title) values('places-owner','Private group') returning id into group_id;
  insert into public.saved_group_members(saved_group_id,member_account,connection_id) values(group_id,'places-member',conn);
  foreach who in array array['places-stranger','places-guest','places-member'] loop
    assert public.meal_social_action(who,'Other','lists-get','{}')->'lists'='[]'::jsonb;
    foreach fn in array array['list-rename','list-delete','list-save','list-remove'] loop
      assert public.meal_social_action(who,'Other',fn,jsonb_build_object('id',lid,'version',2,'name','Stolen',
        'itemId',item,'place',jsonb_build_object('name','Intruder'))) = unavailable, 'Owner scope: '||fn;
      assert public.meal_social_action(who,'Other',fn,jsonb_build_object('id',gen_random_uuid(),'version',2,'name','Stolen',
        'itemId',item,'place',jsonb_build_object('name','Intruder')))=unavailable, 'Unknown scope: '||fn;
    end loop;
    assert public.meal_social_action(who,'Other','lists-share',jsonb_build_object('id',lid))=unavailable;
  end loop;
  assert public.meal_social_action('places-owner','Owner','lists-get','{}')->'lists'=before_lists;
  foreach fn in array array['list-rename','list-delete','list-save','list-remove'] loop
    assert public.meal_social_action('places-owner','Owner',fn,jsonb_build_object('id',lid,'version',1,'name','Stale',
      'itemId',item,'place',jsonb_build_object('name','Stale')))='{"error":"stale"}'::jsonb;
  end loop;
  assert public.meal_social_action('places-owner','Owner','list-create',jsonb_build_object('name',repeat('x',61)))=unavailable;
  assert public.meal_social_action('places-owner','Owner','list-rename',jsonb_build_object('id',lid,'version',2,'name',repeat('x',61)))=unavailable;
  assert public.meal_social_action('places-owner','Owner','list-save',jsonb_build_object('id',lid,'version',2,
    'place',jsonb_build_object('name','Too long','note',repeat('x',201))))=unavailable;
  -- Import merges list names and place name+location case-insensitively.
  r:=public.meal_social_action('places-owner','Owner','lists-import',jsonb_build_object('importId',token,
    'versions',jsonb_build_array(jsonb_build_object('id',lid,'version',2)), 'lists',jsonb_build_array(
      jsonb_build_object('name','pATIOS','places',jsonb_build_array(jsonb_build_object('name','CEDAR','location','TORONTO','note','Device note'),
        jsonb_build_object('name','Oak','location','Toronto','note','New note'))),
      jsonb_build_object('name','PATIOS','places',jsonb_build_array(jsonb_build_object('name','Oak','location','Toronto','note','New note'))))));
  assert r->>'moved'='3';
  assert jsonb_array_length(r->'lists')=1 and jsonb_array_length(r->'lists'->0->'places')=2;
  assert r->'lists'->0->'places'->0->>'note'=E'Existing note\nDevice note';
  assert r->'lists'->0->'places'->1->>'note'='New note';
  before_lists:=r->'lists';
  r:=public.meal_social_action('places-owner','Owner','lists-import',jsonb_build_object('importId',token,'lists','[]'::jsonb,'versions','[]'::jsonb));
  assert r->'lists'=before_lists and r->>'moved'='3', 'Retry never adds or bumps versions';
  -- A stale or oversized import rolls back its earlier newly created list.
  r:=public.meal_social_action('places-owner','Owner','lists-import',jsonb_build_object('importId',gen_random_uuid(),'versions','[]'::jsonb,
    'lists',jsonb_build_array(jsonb_build_object('name','Must roll back','places','[]'::jsonb),jsonb_build_object('name','Patios','places','[]'::jsonb))));
  assert r='{"error":"stale"}'::jsonb;
  assert public.meal_social_action('places-owner','Owner','lists-get','{}')->'lists'=before_lists;
  r:=public.meal_social_action('places-owner','Owner','lists-import',jsonb_build_object('importId',gen_random_uuid(),'versions','[]'::jsonb,
    'lists',jsonb_build_array(jsonb_build_object('name','Must roll back','places',jsonb_build_array(jsonb_build_object('name','Oak','note',repeat('x',201)))))));
  assert r='{"error":"import_limit"}'::jsonb;
  assert public.meal_social_action('places-owner','Owner','lists-get','{}')->'lists'=before_lists;
  -- Move checks source AND destination, with no partial writes.
  r:=public.meal_social_action('places-owner','Owner','list-create','{"name":"Destination"}'); dest:=(r->>'id')::uuid;
  -- Real foreign and random source IDs are indistinguishable, even with a
  -- mismatching source version. Neither can move or change any places.
  r:=public.meal_social_action('places-stranger','Other','list-create','{"name":"Foreign source"}'); other:=(r->>'id')::uuid;
  assert public.meal_social_action('places-owner','Owner','list-save',jsonb_build_object('id',dest,'version',1,
    'sourceId',other,'sourceVersion',999,'sourceItemId',item,'place',jsonb_build_object('name','Intruder')))=unavailable;
  assert public.meal_social_action('places-owner','Owner','list-save',jsonb_build_object('id',dest,'version',1,
    'sourceId',gen_random_uuid(),'sourceVersion',999,'sourceItemId',item,'place',jsonb_build_object('name','Intruder')))=unavailable;
  assert public.meal_social_action('places-owner','Owner','list-save',jsonb_build_object('id',dest,'version',999,
    'sourceId',other,'sourceVersion',999,'sourceItemId',item,'place',jsonb_build_object('name','Intruder')))=unavailable;
  assert public.meal_social_action('places-owner','Owner','list-save',jsonb_build_object('id',dest,'version',999,
    'sourceId',gen_random_uuid(),'sourceVersion',999,'sourceItemId',item,'place',jsonb_build_object('name','Intruder')))=unavailable;
  assert not exists(select 1 from public.meal_place_list_items where list_id=dest);
  r:=public.meal_social_action('places-owner','Owner','list-save',jsonb_build_object('id',dest,'version',1,'sourceId',lid,'sourceVersion',2,
    'sourceItemId',item,'place',jsonb_build_object('name','Cedar','note','Moved')));
  assert r='{"error":"stale"}'::jsonb;
  assert not exists(select 1 from public.meal_place_list_items where list_id=dest);
  r:=public.meal_social_action('places-owner','Owner','list-save',jsonb_build_object('id',dest,'version',1,'sourceId',lid,'sourceVersion',3,
    'sourceItemId',item,'place',jsonb_build_object('name','Cedar','note','Moved')));
  assert not(r ? 'error');
  assert not exists(select 1 from public.meal_place_list_items where id=item);
  assert exists(select 1 from public.meal_place_list_items where list_id=dest and note='Moved');
  -- Both aliases see pre-existing lists, then share all future versions.
  r:=public.meal_social_action('microsoft:places-alias','Alias','list-create','{"name":"Microsoft list"}'); other:=(r->>'id')::uuid;
  r:=public.meal_social_action('microsoft:places-alias','Alias','lists-import',jsonb_build_object('importId',alias_token,
    'versions',jsonb_build_array(jsonb_build_object('id',other,'version',1)),
    'lists',jsonb_build_array(jsonb_build_object('name','Microsoft list','places',jsonb_build_array(jsonb_build_object('name','Alias place','note','Alias note'))))));
  assert r->>'moved'='1';
  insert into public.meal_microsoft_links(microsoft_sub,google_sub) values('places-alias','places-owner');
  assert public.meal_social_action('microsoft:places-alias','Alias','lists-get','{}')=public.meal_social_action('places-owner','Owner','lists-get','{}');
  assert exists(select 1 from public.meal_place_lists where id=other and owner_account='places-owner');
  assert exists(select 1 from public.meal_place_list_imports where import_id=alias_token and owner_account='places-owner');
  r:=public.meal_social_action('microsoft:places-alias','Alias','lists-import',jsonb_build_object('importId',alias_token,'lists','[]'::jsonb,'versions','[]'::jsonb));
  assert r->>'moved'='1';
  select l.version into version from public.meal_place_lists l where id=other;
  assert not(public.meal_social_action('microsoft:places-alias','Alias','list-rename',jsonb_build_object('id',other,'version',version,'name','Linked list')) ? 'error');
  assert public.meal_social_action('places-owner','Owner','lists-get','{}')::text like '%Linked list%';
  -- A completed import receipt survives deleting its lists and linking.
  select l.version into version from public.meal_place_lists l where id=lid;
  perform public.meal_social_action('places-owner','Owner','list-delete',jsonb_build_object('id',lid,'version',version));
  r:=public.meal_social_action('microsoft:places-alias','Alias','lists-import',jsonb_build_object('importId',token,'lists','[]'::jsonb,'versions','[]'::jsonb));
  assert r->>'moved'='3' and not exists(select 1 from public.meal_place_lists where id=lid);
  -- No private list data rides other operations, even for its own owner.
  foreach fn in array array['connections-list','groups-list','invitations-list','suggestions-list','suggestions-status'] loop
    r:=public.meal_social_action('places-owner','Owner',fn,'{}');
    assert r::text not like '%Linked list%' and r::text not like '%Moved%' and r::text not like '%Device note%';
  end loop;
  assert public.meal_planner_action('places-owner','Owner','list','{}')::text not like '%Linked list%';
  foreach role_name in array array['anon','authenticated'] loop
    foreach table_name in array array['meal_place_lists','meal_place_list_items','meal_place_list_imports'] loop
      assert (select relrowsecurity from pg_class where oid=('public.'||table_name)::regclass);
      assert not has_table_privilege(role_name,'public.'||table_name,'SELECT,INSERT,UPDATE,DELETE');
      assert has_table_privilege('service_role','public.'||table_name,'SELECT,INSERT,UPDATE,DELETE');
    end loop;
    foreach fn in array array['meal_social_action(text,text,text,jsonb)','meal_social_before_place_lists(text,text,text,jsonb)',
      'meal_place_lists_get(text)','meal_place_lists_rekey()'] loop
      assert not has_function_privilege(role_name,'public.'||fn,'EXECUTE');
      assert has_function_privilege('service_role','public.'||fn,'EXECUTE');
    end loop;
  end loop;
end $$;

do $$
declare r jsonb; lid uuid; v integer:=1; n integer; before_lists jsonb;
begin
  for n in 1..20 loop
    r:=public.meal_social_action('places-cap','Cap','list-create',jsonb_build_object('name',case when n=1 then repeat('x',60) else 'List '||n end));
    assert not(r ? 'error');
  end loop;
  assert public.meal_social_action('places-cap','Cap','list-create','{"name":"Too many"}')='{"error":"list_limit"}'::jsonb;
  lid:=(r->>'id')::uuid;
  for n in 1..200 loop
    r:=public.meal_social_action('places-cap','Cap','list-save',jsonb_build_object('id',lid,'version',v,
      'place',jsonb_build_object('name','Place '||n,'location','City','note',repeat('x',200))));
    assert not(r ? 'error'); v:=v+1;
  end loop;
  assert public.meal_social_action('places-cap','Cap','list-save',jsonb_build_object('id',lid,'version',v,
    'place',jsonb_build_object('name','Overflow')))='{"error":"place_limit"}'::jsonb;
  -- Updating existing notes remains possible at capacity.
  assert not(public.meal_social_action('places-cap','Cap','list-save',jsonb_build_object('id',lid,'version',v,
    'place',jsonb_build_object('name','Place 1','location','City','note','Updated'))) ? 'error');
  before_lists:=public.meal_social_action('places-cap','Cap','lists-get','{}')->'lists';
  assert public.meal_social_action('places-cap','Cap','lists-import',jsonb_build_object('importId',gen_random_uuid(),'versions','[]'::jsonb,
    'lists',jsonb_build_array(jsonb_build_object('name','Overflow list','places','[]'::jsonb))))='{"error":"list_limit"}'::jsonb;
  assert public.meal_social_action('places-cap','Cap','lists-get','{}')->'lists'=before_lists;
  assert public.meal_social_action('places-cap','Cap','lists-import',jsonb_build_object('importId',gen_random_uuid(),
    'versions',jsonb_build_array(jsonb_build_object('id',lid,'version',v+1)),
    'lists',jsonb_build_array(jsonb_build_object('name','List 20','places',jsonb_build_array(jsonb_build_object('name','Place 2','location','City','note','Extra'))))))
    ='{"error":"import_limit"}'::jsonb, 'Merged notes never truncate the existing note';
  assert public.meal_social_action('places-cap','Cap','lists-get','{}')->'lists'=before_lists;
end $$;

do $$
declare n integer; who text; r jsonb; lid uuid; kept uuid[]; token uuid:=gen_random_uuid();
begin
  foreach who in array array['places-link-cap','microsoft:places-link-cap-alias'] loop
    for n in 1..15 loop
      r:=public.meal_social_action(who,'Owner','list-create',jsonb_build_object('name','Keep list '||n));
      assert not(r ? 'error');
    end loop;
  end loop;
  select array_agg(id order by id) into kept from public.meal_place_lists
    where owner_account in ('places-link-cap','microsoft:places-link-cap-alias');
  insert into public.meal_microsoft_links(microsoft_sub,google_sub) values('places-link-cap-alias','places-link-cap');
  assert (select array_agg(id order by id) from public.meal_place_lists where owner_account='places-link-cap')=kept;
  assert jsonb_array_length(public.meal_social_action('places-link-cap','Owner','lists-get','{}')->'lists')=30;
  assert public.meal_social_action('microsoft:places-link-cap-alias','Alias','lists-get','{}')=
    public.meal_social_action('places-link-cap','Owner','lists-get','{}');
  assert public.meal_social_action('places-link-cap','Owner','list-create','{"name":"Too many"}')='{"error":"list_limit"}'::jsonb;
  assert public.meal_social_action('places-link-cap','Owner','lists-import',jsonb_build_object('importId',token,'versions','[]'::jsonb,
    'lists',jsonb_build_array(jsonb_build_object('name','New import list','places','[]'::jsonb))))='{"error":"list_limit"}'::jsonb;
  select id into lid from public.meal_place_lists where owner_account='places-link-cap' and name='Keep list 1' order by created_at,id limit 1;
  -- Existing lists remain editable/importable while over the new-list cap.
  assert not(public.meal_social_action('places-link-cap','Owner','lists-import',jsonb_build_object('importId',token,
    'versions',jsonb_build_array(jsonb_build_object('id',lid,'version',(select version from public.meal_place_lists where id=lid))),
    'lists',jsonb_build_array(jsonb_build_object('name','Keep list 1','places',jsonb_build_array(jsonb_build_object('name','Kept place')))))) ? 'error');
  assert (select count(*) from public.meal_place_lists where owner_account='places-link-cap')=30;
end $$;

set local role authenticated;
do $$ begin
  begin perform * from public.meal_place_lists; raise exception 'Client read private lists'; exception when insufficient_privilege then null; end;
  begin perform public.meal_place_lists_get('places-owner'); raise exception 'Client called owner RPC'; exception when insufficient_privilege then null; end;
end $$;
reset role;
