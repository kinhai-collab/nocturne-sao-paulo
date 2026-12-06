-- Two attendees share a display name. Only the connected attendee has a handle.
do $$
declare meal uuid; invitation uuid; handle uuid; host_handle uuid; result jsonb;
begin
  insert into public.meal_plans(owner,details) values('photo-host',
    '{"title":"Dinner","hostName":"Host","selectedTime":"2099-05-10T20:00:00Z","restaurant":"Cafe","times":[],"restaurants":[]}')
    returning id,invite into meal,invitation;
  insert into public.meal_plan_members(meal_id,account,display_name,response) values
    (meal,'photo-viewer','Viewer',null),(meal,'photo-peer','Sam','{"attendance":"going"}'),
    (meal,'photo-unknown','Sam','{"attendance":"going"}'),(meal,'photo-tentative','Friend','{"attendance":"maybe"}');
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state) values
    ('photo-peer','photo-viewer','Sam','Viewer','active') returning id into handle;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state) values
    ('photo-host','photo-viewer','Host','Viewer','active') returning id into host_handle;
  result:=public.meal_planner_action('photo-viewer','Viewer','list','{}')->0;
  assert result->>'hostProfile'=host_handle::text;
  assert result->'attendanceResponses'=jsonb_build_array(
    jsonb_build_object('name','Sam','attendance','going','profileHandle',handle),
    '{"name":"Sam","attendance":"going"}'::jsonb);
  assert public.meal_profile_invite_handles('photo-viewer',array[invitation])->>invitation::text=host_handle::text;
  assert public.meal_profile_invite_handles('photo-unknown',array[invitation])='{}';
  perform public.meal_social_action('photo-viewer','Viewer','diet-save','{"tags":["vegan"],"note":"","consentVersion":1}');
  assert public.meal_social_action('photo-host','Host','dinner-diets',jsonb_build_object('mealId',meal))->0->>'profileHandle'=host_handle::text;
  insert into public.dinner_blocks(blocker_account,blocked_account) values('photo-host','photo-viewer');
  assert public.meal_profile_invite_handles('photo-viewer',array[invitation])='{}';
  assert not (public.meal_planner_action('photo-viewer','Viewer','list','{}')->0 ? 'hostProfile');
  assert not has_function_privilege('anon','public.meal_profile_invite_handles(text,uuid[])','execute');
end $$;
