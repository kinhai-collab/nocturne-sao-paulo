-- The original invitation link can still be claimed. A delayed decline must
-- never override a later join or revive a target removed by the host.
do $$
declare
  plan uuid; code uuid; connection uuid; args jsonb; host_args jsonb;
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('host','recipient','Host','Ari Lane','active') returning id into connection;
  insert into public.meal_plans(owner,details) values('host','{"title":"Dinner","hostName":"Host","times":[],"restaurants":[]}')
    returning id,invite into plan,code;
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id)
    values(plan,'host','recipient',connection);
  args:=jsonb_build_object('invite',code);
  host_args:=jsonb_build_object('mealId',plan);
  assert public.meal_social_action('recipient','Ari Lane','invitation-decline',args)='{"ok":true}'::jsonb;
  assert public.meal_social_action('host','Host','targets-set',host_args||jsonb_build_object('targets',jsonb_build_array(connection)))='{"ok":true}'::jsonb;
  assert public.meal_social_action('recipient','Ari Lane','invitations-list','{}')='[]'::jsonb, 'Saving the same targets preserves the decline';
  assert public.meal_planner_action('recipient','Ari Lane','join',args)->>'id'=plan::text;
  assert public.meal_social_action('host','Host','targets-list',host_args)->0->>'state'='joined';
  assert public.meal_social_action('recipient','Ari Lane','invitation-decline',args)='{"error":"unavailable"}'::jsonb;
  assert exists(select 1 from public.meal_plan_members where meal_id=plan and account='recipient' and response is null);

  insert into public.meal_plans(owner,details) values('host','{"times":[],"restaurants":[]}')
    returning id,invite into plan,code;
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id)
    values(plan,'host','recipient',connection);
  args:=jsonb_build_object('invite',code);
  assert public.meal_social_action('recipient','Ari Lane','invitation-decline',args)='{"ok":true}'::jsonb;
  assert public.meal_social_action('recipient','Ari Lane','connection-remove',jsonb_build_object('id',connection))='{"ok":true}'::jsonb;
  assert public.meal_social_action('host','Host','targets-list',jsonb_build_object('mealId',plan))='[]'::jsonb;
  assert public.meal_social_action('recipient','Ari Lane','invitation-decline',args)='{"error":"unavailable"}'::jsonb;
  assert not exists(select 1 from public.dinner_invitation_targets where meal_id=plan);
end $$;
