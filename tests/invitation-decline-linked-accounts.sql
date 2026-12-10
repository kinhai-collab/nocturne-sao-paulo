-- Both sign-ins can receive the same targeted dinner before linking. Each
-- collision preserves a join first, then a decline from either identity.
do $$
declare
  google_account constant text := 'google-recipient';
  ms_account constant text := 'microsoft:decline-linked';
  google_connection uuid; ms_connection uuid; plan uuid; code uuid;
  declined_plans uuid[] := '{}'; joined_plan uuid; i integer;
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('a-host',google_account,'Host','Ari','active') returning id into google_connection;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('a-host',ms_account,'Host','Ari','active') returning id into ms_connection;
  for i in 1..3 loop
    insert into public.meal_plans(owner,details) values('a-host','{"title":"Dinner","hostName":"Host","times":[],"restaurants":[]}')
      returning id,invite into plan,code;
    insert into public.dinner_invitation_targets(meal_id,host_account,target_account,connection_id)
      values(plan,'a-host',google_account,google_connection),(plan,'a-host',ms_account,ms_connection);
    assert public.meal_social_action(case when i=1 then ms_account else google_account end,'Ari','invitation-decline',
      jsonb_build_object('invite',code))='{"ok":true}'::jsonb;
    if i=3 then
      assert public.meal_planner_action(ms_account,'Ari','join',jsonb_build_object('invite',code))->>'id'=plan::text;
      joined_plan:=plan;
    else
      declined_plans:=array_append(declined_plans,plan);
    end if;
  end loop;

  assert public.meal_microsoft_action('decline-linked','Ari','link','{}',google_account)='{"linked":true}'::jsonb;
  foreach plan in array declined_plans loop
    select invite into strict code from public.meal_plans where id=plan;
    assert public.meal_social_action(ms_account,'Ari','invitation-decline',jsonb_build_object('invite',code))='{"ok":true}'::jsonb;
    assert public.meal_social_action('a-host','Host','targets-list',jsonb_build_object('mealId',plan))=
      jsonb_build_array(jsonb_build_object('id',google_connection,'name','Ari','state','declined'));
  end loop;
  assert public.meal_social_action(google_account,'Ari','invitations-list','{}')='[]'::jsonb;
  assert public.meal_social_action('a-host','Host','targets-list',jsonb_build_object('mealId',joined_plan))->0->>'state'='joined';
  assert not exists(select 1 from public.dinner_invitation_targets where target_account=ms_account);
end $$;

-- A host's account merge can keep an invitation while suppressing the
-- relationship because the other sign-in dismissed a connection suggestion.
do $$
declare
  host constant text := 'a-tomb-host';
  alias_host constant text := 'microsoft:decline-tomb-host';
  recipient constant text := 'z-tomb-recipient';
  active_id uuid; pending_id uuid; plan uuid; code uuid; invite_args jsonb; host_args jsonb;
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values(host,recipient,'Host','Ari','active') returning id into active_id;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values(alias_host,recipient,'Host','Ari','pending') returning id into pending_id;
  insert into public.dinner_connection_suggestions(connection_id,dismissed_b_at) values(pending_id,now());
  insert into public.meal_plans(owner,details) values(host,'{"title":"Dinner","hostName":"Host","times":[],"restaurants":[]}')
    returning id,invite into plan,code;
  host_args:=jsonb_build_object('mealId',plan);
  invite_args:=jsonb_build_object('invite',code);
  assert public.meal_social_action(host,'Host','targets-set',host_args||jsonb_build_object('targets',jsonb_build_array(active_id)))='{"ok":true}'::jsonb;
  assert public.meal_microsoft_action('decline-tomb-host','Host','link','{}',host)='{"linked":true}'::jsonb;
  assert (select state='pending' from public.dinner_connections where id=active_id);
  assert exists(select 1 from public.dinner_connection_suggestions where connection_id=active_id and dismissed_b_at is not null);
  assert public.meal_social_action(host,'Host','targets-list',host_args)='[]'::jsonb;
  assert public.meal_social_action(recipient,'Ari','invitations-list','{}')->0->>'invite'=code::text;
  assert public.meal_social_action(recipient,'Ari','invitation-decline',invite_args)='{"ok":true}'::jsonb;
  assert public.meal_social_action(recipient,'Ari','invitations-list','{}')='[]'::jsonb;
  assert public.meal_social_action(host,'Host','targets-list',host_args)='[{"state":"declined"}]'::jsonb,
    'The host may see only the explicit RSVP, without a name or connection handle';
  assert public.meal_social_action(recipient,'Ari','targets-list',host_args)='{"error":"unavailable"}'::jsonb;
  assert public.meal_social_action('stranger','Stranger','targets-list',host_args)='{"error":"unavailable"}'::jsonb;
  update public.dinner_connections set state='removed' where id=active_id;
  assert public.meal_social_action(host,'Host','targets-list',host_args)='[]'::jsonb;
  update public.dinner_connections set state='pending' where id=active_id;
  insert into public.dinner_blocks(blocker_account,blocked_account) values(recipient,host);
  assert public.meal_social_action(host,'Host','targets-list',host_args)='[]'::jsonb;
  delete from public.dinner_blocks where blocker_account=recipient and blocked_account=host;
  insert into public.dinner_blocks(blocker_account,blocked_account) values(host,recipient);
  assert public.meal_social_action(host,'Host','targets-list',host_args)='[]'::jsonb;
  delete from public.dinner_blocks where blocker_account=host and blocked_account=recipient;

  -- Some legacy plans still store the linked host's provider-prefixed owner.
  update public.meal_plans set owner=alias_host where id=plan;
  assert public.meal_social_action(recipient,'Ari','invitation-decline',invite_args)='{"ok":true}'::jsonb;
  insert into public.dinner_blocks(blocker_account,blocked_account) values(host,recipient);
  assert public.meal_social_action(recipient,'Ari','invitation-decline',invite_args)='{"error":"unavailable"}'::jsonb;
end $$;
