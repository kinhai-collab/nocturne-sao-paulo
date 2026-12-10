-- A private invitation response changes only the recipient's row. A second
-- recipient and a member with a ballot are deliberately on the same dinner.
do $$
declare
  plan uuid; code uuid; recipient_connection uuid; other_connection uuid;
  invitation jsonb; recipient_row tid; host_list jsonb; voter_list jsonb; notice_id uuid;
  rpc regprocedure := 'public.meal_social_action(text,text,text,jsonb)'::regprocedure;
begin
  assert (select prosecdef and proconfig @> array['search_path=""'] from pg_proc where oid=rpc);
  assert has_function_privilege('service_role',rpc,'execute');
  assert not has_function_privilege('anon',rpc,'execute');
  assert not has_function_privilege('authenticated',rpc,'execute');

  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('decline-host','decline-recipient','Host','Ari Lane','active') returning id into recipient_connection;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('decline-host','decline-second','Host','Bo','active') returning id into other_connection;
  insert into public.meal_plans(owner,details)
    values('decline-host','{"title":"Dinner","hostName":"Host","times":["2099-01-01T19:00:00Z"],"restaurants":["Cafe"]}')
    returning id,invite into plan,code;
  insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id)
    values(plan,'decline-host','decline-recipient',recipient_connection),(plan,'decline-host','decline-second',other_connection);
  insert into public.meal_plan_members(meal_id,account,display_name,response)
    values(plan,'decline-voter','Private voter','{"times":["2099-01-01T19:00:00Z"],"restaurants":["Cafe"]}');
  select id into strict notice_id from public.dinner_notifications where meal_id=plan and recipient='decline-recipient';

  set local role service_role;
  invitation:=public.meal_social_action('decline-recipient','Ari Lane','invitations-list','{}')->0;
  assert invitation=jsonb_build_object('invite',code,'title','Dinner','hostName','Host');
  host_list:=public.meal_planner_action('decline-host','Host','list','{}');
  voter_list:=public.meal_planner_action('decline-voter','Private voter','list','{}');
  assert public.meal_social_action('decline-recipient','Ari Lane','invitation-decline',
    jsonb_build_object('invite',invitation->'invite'))='{"ok":true}'::jsonb;
  reset role;
  select ctid into strict recipient_row from public.dinner_invitation_targets
    where meal_id=plan and target_account='decline-recipient' and state='declined';
  assert public.meal_social_action('decline-recipient','Ari Lane','invitation-decline',invitation)='{"ok":true}'::jsonb;
  assert (select ctid=recipient_row from public.dinner_invitation_targets where meal_id=plan and target_account='decline-recipient'),
    'A replay must not rewrite even the invitation row';

  assert public.meal_social_action('decline-recipient','Ari Lane','invitations-list','{}')='[]'::jsonb;
  assert public.meal_social_action('decline-second','Bo','invitations-list','{}')=jsonb_build_array(invitation);
  assert public.meal_social_action('decline-host','Host','targets-list',jsonb_build_object('mealId',plan))=
    jsonb_build_array(jsonb_build_object('id',recipient_connection,'name','Ari Lane','state','declined'),
      jsonb_build_object('id',other_connection,'name','Bo','state','invited'));
  assert public.meal_social_action('decline-voter','Private voter','targets-list',jsonb_build_object('mealId',plan))='{"error":"unavailable"}'::jsonb;
  assert public.meal_planner_action('decline-host','Host','list','{}')=host_list, 'Host poll projection and anonymous totals are unchanged';
  assert public.meal_planner_action('decline-voter','Private voter','list','{}')=voter_list, 'Peers see neither the decline nor the target';
  assert public.meal_planner_action('decline-recipient','Ari Lane','list','{}')='[]'::jsonb;
  assert public.meal_planner_action('decline-recipient','Ari Lane','respond',
    jsonb_build_object('id',plan,'vote','{"times":[],"restaurants":[]}'::jsonb)) ? 'error';
  assert not exists(select 1 from public.meal_plan_members where meal_id=plan and account='decline-recipient');
  assert (select count(*)=2 and bool_and(kind='invited') from public.dinner_notifications where meal_id=plan),
    'The two original invitation notices remain the only notifications';
  assert public.meal_social_action('decline-recipient','Ari Lane','notification-open',jsonb_build_object('id',notice_id))=
    '{"error":"unavailable"}'::jsonb, 'Historical notices follow existing pending-target checks';
end $$;
