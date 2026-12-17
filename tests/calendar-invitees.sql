do $$
declare
  canonical constant text := 'invitee-canonical';
  alias constant text := 'microsoft:invitee-alias';
  dinner uuid; legacy uuid; hosted uuid;
  invitees constant text := 'public.meal_calendar_invitees';
  disconnect_rpc constant text := 'public.meal_calendar_disconnect(text,text)';
begin
  assert (select relrowsecurity from pg_class where oid=invitees::regclass);
  assert not has_table_privilege('anon',invitees,'select') and not has_table_privilege('authenticated',invitees,'insert');
  assert has_table_privilege('service_role',invitees,'select,insert,update,delete');
  assert (select relrowsecurity from pg_class where oid='public.meal_calendar_legacy_attendees'::regclass);
  assert not has_table_privilege('anon','public.meal_calendar_legacy_attendees','select')
    and not has_table_privilege('authenticated','public.meal_calendar_legacy_attendees','insert');
  assert not has_function_privilege('anon',disconnect_rpc,'execute') and not has_function_privilege('authenticated',disconnect_rpc,'execute');
  assert has_function_privilege('service_role',disconnect_rpc,'execute');
  assert has_function_privilege('service_role','public.meal_calendar_enqueue_account(text)','execute');
  assert not has_function_privilege('authenticated','public.meal_calendar_enqueue_account(text)','execute');
  assert not has_function_privilege('anon','public.meal_calendar_enqueue_account(text)','execute');

  insert into public.meal_plans(owner,details) values('invitee-host','{}') returning id into dinner;
  insert into public.meal_plans(owner,details) values('invitee-host','{}') returning id into legacy;
  insert into public.meal_plans(owner,details) values(alias,'{}') returning id into hosted;
  insert into public.meal_plan_members(meal_id,account,display_name)
    values(dinner,alias,'Guest'),(dinner,canonical,'Guest'),(legacy,alias,'Guest'),(hosted,'hosted-guest','Guest');
  insert into public.meal_calendar_events(meal_id,account,provider,email,event_id,payload_hash) values
    (dinner,'invitee-host','google','host@example.test','stable','v2:hash'),
    (legacy,'invitee-host','google','host@example.test','existing','old-hash'),
    (hosted,alias,'microsoft','ms-host@example.test','host-event','v2:hash');
  insert into public.meal_calendar_legacy_attendees(meal_id,account,attendee_hash) values
    (dinner,alias,repeat('a',64)),(dinner,canonical,repeat('a',64)),(dinner,alias,repeat('b',64)),
    (hosted,'hosted-guest',repeat('c',64));
  insert into public.meal_calendar_invitees(meal_id,account,email,source)
    values(hosted,'hosted-guest','hosted-guest@example.test','profile');
  insert into public.meal_calendar_replies(meal_id,account,provider) values(hosted,'hosted-guest','email');
  insert into public.meal_calendar_profiles(account,email) values(alias,'before-refresh@example.test'),(canonical,'dest@example.test');
  -- The normal sign-in which queues a refresh may change the profile first.
  update public.meal_calendar_profiles set email='old-profile@example.test' where account=alias;
  assert exists(select 1 from public.meal_calendar_invitees where meal_id=legacy and account=alias
    and email='before-refresh@example.test' and source='legacy_candidate');
  assert not exists(select 1 from public.meal_calendar_invitees where meal_id=dinner);

  insert into public.meal_calendar_connections(account,provider,subject,email,refresh_cipher,scopes) values
    (alias,'google','dropped','DROPPED@example.test','cipher','scopes'),
    (alias,'microsoft','preserved','outlook@example.test','cipher','scopes'),
    (canonical,'google','destination','dest@example.test','cipher','scopes');
  insert into public.meal_calendar_invitees(meal_id,account,email,source) values
    (dinner,alias,'dropped@example.test','google'),(dinner,alias,'outlook@example.test','microsoft'),
    (dinner,alias,'shared@example.test','profile'),(dinner,canonical,'shared@example.test','google'),
    (dinner,canonical,'dest@example.test','google');
  insert into public.meal_calendar_replies(meal_id,account,provider,calendar_copies) values
    (dinner,alias,'microsoft','{"microsoft":{"event_id":"ms-copy"},"google":{"event_id":"dropped-copy"}}'),
    (dinner,canonical,'google','{"google":{"event_id":"google-copy"}}');
  delete from public.meal_calendar_jobs where meal_id in (dinner,legacy,hosted);
  assert public.meal_microsoft_action('invitee-alias','Guest','link','{}',canonical)='{"linked":true}'::jsonb;
  set constraints all immediate; -- the link created the canonical memberships after the insert trigger
  assert not exists(select 1 from public.meal_calendar_invitees where account=alias);
  assert (select count(*)=2 and bool_and(account=canonical) from public.meal_calendar_legacy_attendees where meal_id=dinner);
  assert (select departed_attendee_hashes='{}' from public.meal_calendar_events where meal_id=legacy),
    'Linking jointly owned mailboxes did not remove a member from this dinner';
  assert (select count(*)=4 from public.meal_calendar_invitees where meal_id=dinner and account=canonical);
  assert (select source='linked' from public.meal_calendar_invitees where meal_id=dinner and email='dropped@example.test');
  assert (select source='profile' from public.meal_calendar_invitees where meal_id=dinner and email='shared@example.test');
  assert (select source='microsoft' from public.meal_calendar_invitees where meal_id=dinner and email='outlook@example.test');
  assert (select count(*)=3 from public.meal_calendar_invitees where meal_id=legacy and account=canonical
    and source='legacy_candidate' and email in ('before-refresh@example.test','old-profile@example.test','dropped@example.test'));
  assert (select calendar_copies='{"microsoft":{"event_id":"ms-copy"},"google":{"event_id":"google-copy"}}'::jsonb
    from public.meal_calendar_replies where meal_id=dinner and account=canonical);
  assert (select count(*)=2 from public.meal_calendar_connections where account=canonical
    and email in ('dest@example.test','outlook@example.test'));
  assert (select count(*)=3 from public.meal_calendar_jobs where meal_id in (dinner,legacy,hosted));

  delete from public.meal_calendar_jobs where meal_id in (dinner,legacy,hosted);
  perform public.meal_calendar_disconnect(canonical,'google');
  assert (select count(*)=3 and bool_and(generation=1) from public.meal_calendar_jobs where meal_id in (dinner,legacy,hosted)),
    'Disconnect must queue joined and owned dinners in its transaction';
  perform public.meal_calendar_disconnect(canonical,'google'); -- safe retry after a lost response
  assert (select count(*)=3 and bool_and(generation=2) from public.meal_calendar_jobs where meal_id in (dinner,legacy,hosted)),
    'Retry must requeue the same invitations even when the connection is already gone';
  assert not exists(select 1 from public.meal_calendar_connections where account=canonical and provider='google');
  assert (select calendar_copies='{"microsoft":{"event_id":"ms-copy"}}'::jsonb
    from public.meal_calendar_replies where meal_id=dinner and account=canonical);
  assert (select count(*)=2 from public.meal_calendar_invitees where email='dest@example.test' and source='disconnected');
  assert (select count(*)=3 from public.meal_calendar_invitees where meal_id=dinner and account=canonical
    and source in ('linked','profile','microsoft'));
  insert into public.meal_calendar_connections(account,provider,subject,email,refresh_cipher,scopes)
    values(canonical,'google','destination','DEST@example.test','cipher','scopes');
  assert (select count(*)=2 from public.meal_calendar_invitees where email='dest@example.test' and source='google');

  -- Disconnecting either of two providers with the same mailbox leaves the
  -- invitation associated with the other provider until both disconnect.
  update public.meal_calendar_connections set email='Dest@example.test' where account=canonical and provider='microsoft';
  perform public.meal_calendar_disconnect(canonical,'google');
  assert (select source='microsoft' from public.meal_calendar_invitees where meal_id=dinner and email='dest@example.test');
  perform public.meal_calendar_disconnect(canonical,'microsoft');
  assert (select source='disconnected' from public.meal_calendar_invitees where meal_id=dinner and email='dest@example.test');
  assert (select source='microsoft' from public.meal_calendar_invitees where meal_id=dinner and email='outlook@example.test'),
    'An earlier mailbox was never explicitly disconnected';

  -- The same calendar address can be owned by multiple members. Cascading
  -- membership deletion removes only the departing member's retained addresses.
  insert into public.meal_plan_members(meal_id,account,display_name) values(dinner,'other-invitee','Other');
  insert into public.meal_calendar_invitees(meal_id,account,email,source) values(dinner,'other-invitee','shared@example.test','profile');
  delete from public.meal_calendar_jobs where meal_id=dinner;
  delete from public.meal_plan_members where meal_id=dinner and account=canonical;
  assert exists(select 1 from public.meal_calendar_jobs where meal_id=dinner);
  assert not exists(select 1 from public.meal_calendar_replies where meal_id=dinner and account=canonical),
    'A new membership must discover its new invitation rather than the removed copy';
  assert not exists(select 1 from public.meal_calendar_legacy_attendees where meal_id=dinner);
  assert (select count(*)=1 and bool_and(account='other-invitee') from public.meal_calendar_invitees where meal_id=dinner);
  assert exists(select 1 from public.meal_calendar_invitees where account=canonical);
  assert public.meal_delete_account('invitee-alias',true)='{"ok":true}'::jsonb;
  assert not exists(select 1 from public.meal_calendar_invitees where account in (canonical,alias));
  assert not exists(select 1 from public.meal_calendar_replies where account in (canonical,alias));
  assert exists(select 1 from public.meal_plan_members where meal_id=hosted and account='hosted-guest');
  assert not exists(select 1 from public.meal_calendar_invitees where meal_id=hosted);
  assert not exists(select 1 from public.meal_calendar_legacy_attendees where meal_id=hosted);
  assert not exists(select 1 from public.meal_calendar_replies where meal_id=hosted);
  assert (select count(*)=1 from public.meal_calendar_invitees where meal_id=dinner);
  delete from public.meal_plans where id=dinner;
  assert not exists(select 1 from public.meal_calendar_invitees where meal_id=dinner);
end $$;

-- A member erased before the first upgraded sync leaves a salted hash for each
-- identifiable address. Values below use the worker's UTF-8 SHA-256 format.
do $$
declare
  dinner constant uuid:='10000000-0000-4000-8000-000000000001';
  guest constant text:='leaving-before-bootstrap';
begin
  insert into public.meal_plans(id,owner,details) values(dinner,'legacy-host','{}');
  insert into public.meal_plan_members(meal_id,account,display_name) values(dinner,guest,'Guest');
  insert into public.meal_calendar_events(meal_id,account,provider,email,event_id,payload_hash)
    values(dinner,'legacy-host','google','host@example.test','existing','legacy-format');
  insert into public.meal_calendar_profiles(account,email) values(guest,'LEAVING-PROFILE@Example.Test');
  insert into public.meal_calendar_connections(account,provider,subject,email,refresh_cipher,scopes)
    values(guest,'google','departed-sub',' leaving-calendar@example.test ','cipher','scopes');
  insert into public.meal_calendar_invitees(meal_id,account,email,source)
    values(dinner,guest,'leaving-ledger@example.test','legacy_candidate');
  assert public.meal_delete_account(guest,false)='{"ok":true}'::jsonb;
  assert (select departed_attendee_hashes=array[
    '043fed5f8031acb9739b9ed1bdfb4b281f4babde4c8487b8fd05901e8cdf9921',
    '1420577a2243fcbaff5b8eb14680c75ce566aa63cbf896d0812ab48aff258ce7',
    '79586225b5054cc3fa3b90d8cfb2c215c37b48d76ac55638d108506367ca2729']
    from public.meal_calendar_events where meal_id=dinner);
  assert not exists(select 1 from public.meal_calendar_invitees where meal_id=dinner);
end $$;
