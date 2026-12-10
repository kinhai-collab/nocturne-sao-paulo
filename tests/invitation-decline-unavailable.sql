-- Each unavailable case must use the same response and leave its target alone.
do $$
declare
  plan uuid; code uuid; connection uuid; args jsonb; caller text;
  unavailable constant jsonb := '{"error":"unavailable"}';
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('host','recipient','Host','Guest','active') returning id into connection;
  insert into public.meal_plans(owner,details) values('host','{"title":"Dinner","hostName":"Host","times":[],"restaurants":[]}')
    returning id,invite into plan,code;
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id)
    values(plan,'host','recipient',connection);
  args:=jsonb_build_object('invite',code);

  foreach caller in array array['other','host','',null] loop
    assert public.meal_social_action(caller,'Guest','invitation-decline',args||'{"target_account":"recipient"}')=unavailable;
  end loop;
  assert public.meal_social_action('recipient','Guest','invitation-decline',jsonb_build_object('invite',gen_random_uuid()))=unavailable;
  assert public.meal_social_action('recipient','Guest','invitation-decline','{}')=unavailable;
  assert public.meal_social_action('recipient','Guest','invitation-decline','{"invite":"bad"}')=unavailable;
  foreach caller in array array['host','recipient'] loop
    insert into public.dinner_blocks(blocker_account,blocked_account)
      values(caller,case caller when 'host' then 'recipient' else 'host' end);
    assert public.meal_social_action('recipient','Guest','invitation-decline',args)=unavailable;
    delete from public.dinner_blocks where blocker_account=caller;
  end loop;
  update public.dinner_invitation_targets set expires_at=now() where meal_id=plan;
  assert public.meal_social_action('recipient','Guest','invitation-decline',args)=unavailable;
  update public.dinner_invitation_targets set expires_at=null where meal_id=plan;
  insert into public.meal_plan_members(meal_id,account,display_name) values(plan,'recipient','Guest');
  assert public.meal_social_action('recipient','Guest','invitation-decline',args)=unavailable, 'Existing member with stale invited target';
  delete from public.meal_plan_members where meal_id=plan and account='recipient';
  update public.meal_plans set details=details||'{"cancelled":true}' where id=plan;
  assert public.meal_social_action('recipient','Guest','invitation-decline',args)=unavailable;
  assert (select state='invited' from public.dinner_invitation_targets where meal_id=plan);
end $$;
