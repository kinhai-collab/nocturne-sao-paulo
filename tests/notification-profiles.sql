do $$
declare viewer constant text:='notice-viewer'; host constant text:='notice-host'; meal uuid; conn uuid;
  args constant jsonb:='{"offset":0}'; items jsonb; snap jsonb;
begin
  insert into public.meal_plans(owner,details) values(host,'{"title":"Dinner","hostName":"Kira Family","times":[],"restaurants":[]}')
    returning id into meal;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state) values(host,viewer,'Kira Family','Viewer','active')
    returning id into conn;
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id)
    values(meal,host,viewer,conn);
  items:=public.meal_notifications_list(viewer,'Viewer',args)->'items';
  assert jsonb_array_length(items)=1 and items->0->>'hostProfile'=conn::text;
  snap:=items->0->'snapshot';
  assert snap='{"hostFirstName":"Kira","title":"Dinner"}'::jsonb;
  assert public.meal_notifications_list('unrelated-viewer','Other',args)->'items'='[]'::jsonb;
  update public.dinner_invitation_targets set expires_at=now()-interval '1 day' where meal_id=meal;
  assert not (public.meal_notifications_list(viewer,'Viewer',args)->'items'->0 ? 'hostProfile');
  insert into public.meal_plan_members(meal_id,account,display_name) values(meal,viewer,'Viewer');
  update public.meal_plans set details=details||'{"cancelled":true}'::jsonb where id=meal;
  items:=public.meal_notifications_list(viewer,'Viewer',args)->'items';
  assert exists(select 1 from jsonb_array_elements(items) i where i->>'kind'='cancelled' and i->>'hostProfile'=conn::text);
  insert into public.dinner_blocks(blocker_account,blocked_account) values(viewer,host);
  assert not exists(select 1 from jsonb_array_elements(public.meal_notifications_list(viewer,'Viewer',args)->'items') i where i ? 'hostProfile');
  delete from public.dinner_blocks where blocker_account=viewer and blocked_account=host;
  update public.meal_plans set details=details||'{"hostRemoved":true}'::jsonb where id=meal;
  update public.dinner_notifications set snapshot=snapshot-'hostFirstName' where meal_id=meal;
  items:=public.meal_notifications_list(viewer,'Viewer',args)->'items';
  assert not exists(select 1 from jsonb_array_elements(items) i where i ? 'hostProfile' or i->'snapshot' ? 'hostFirstName');
  assert not has_function_privilege('anon','public.meal_notifications_list(text,text,jsonb)','execute');
  assert not has_function_privilege('authenticated','public.meal_notifications_list(text,text,jsonb)','execute');
end $$;
