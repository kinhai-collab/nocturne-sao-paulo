-- One address can belong to two guests. Removing one membership must leave the
-- other guest's invitation intact. The link action creates its destination
-- membership after the calendar link trigger has moved the invitation history.
create table public.meal_calendar_invitees (
  meal_id uuid not null references public.meal_calendar_events(meal_id) on delete cascade,
  account text not null,
  email text not null check (email <> '' and email = lower(btrim(email))),
  source text not null check (source in ('google','microsoft','profile','linked','legacy_candidate','disconnected')),
  invited_at timestamptz not null default now(),
  primary key (meal_id,account,email),
  foreign key (meal_id,account) references public.meal_plan_members(meal_id,account)
    on delete cascade deferrable initially deferred
);
create index meal_calendar_invitees_account_email_idx on public.meal_calendar_invitees(account,email);
alter table public.meal_calendar_invitees enable row level security;
revoke all on public.meal_calendar_invitees from public,anon,authenticated;
grant select,insert,update,delete on public.meal_calendar_invitees to service_role;

-- The old event didn't record which guest owned each address. For an address
-- with no surviving match, store only its plan-specific digest and the guests
-- present at discovery. Cascade removes the last claim when those guests leave.
create table public.meal_calendar_legacy_attendees (
  meal_id uuid not null references public.meal_calendar_events(meal_id) on delete cascade,
  account text not null,
  attendee_hash text not null check (attendee_hash ~ '^[0-9a-f]{64}$'),
  primary key (meal_id,account,attendee_hash),
  foreign key (meal_id,account) references public.meal_plan_members(meal_id,account)
    on delete cascade deferrable initially deferred
);
create index meal_calendar_legacy_attendees_account_idx on public.meal_calendar_legacy_attendees(account);
alter table public.meal_calendar_legacy_attendees enable row level security;
revoke all on public.meal_calendar_legacy_attendees from public,anon,authenticated;
grant select,insert,update,delete on public.meal_calendar_legacy_attendees to service_role;

alter table public.meal_calendar_events add column departed_attendee_hashes text[] not null default '{}';
alter table public.meal_calendar_replies add column calendar_copies jsonb not null default '{}'::jsonb;
-- Bound new receipts to membership too, including a late provider response
-- arriving after the guest leaves or deletes the account. Existing summary
-- rows can predate this invariant and need no migration-time rewrite.
alter table public.meal_calendar_replies add constraint meal_calendar_replies_member_fk
  foreign key (meal_id,account) references public.meal_plan_members(meal_id,account)
  on delete cascade deferrable initially deferred not valid;

create function public.meal_calendar_enqueue_account(actor text) returns void language plpgsql set search_path='' as $$
begin
  perform public.meal_calendar_enqueue(d.id) from (
    select id from public.meal_plans where owner=actor
    union select meal_id from public.meal_plan_members where account=actor
  ) d order by d.id;
end $$;
revoke all on function public.meal_calendar_enqueue_account(text) from public,anon,authenticated;
grant execute on function public.meal_calendar_enqueue_account(text) to service_role;

-- Keep a marker for the existing dinner even when disconnect precedes its first
-- post-migration sync. An old host attendee or sign-in profile can still contain
-- the disconnected address. Only a real reconnection should reactivate it.
create function public.meal_calendar_disconnect(actor text,target_provider text)
returns void language plpgsql set search_path='' as $$
declare mailbox text; remaining_provider text;
begin
  -- Lock both provider slots in a fixed order. Two simultaneous disconnects
  -- sharing a mailbox must agree which (if any) provider still receives it.
  perform 1 from public.meal_calendar_connections where account=actor order by provider for update;
  delete from public.meal_calendar_oauth_states where account=actor and provider=target_provider;
  delete from public.meal_calendar_connections where account=actor and provider=target_provider
    returning lower(btrim(email)) into mailbox;
  if nullif(mailbox,'') is not null then
    update public.meal_calendar_replies set calendar_copies=calendar_copies-target_provider
      where account=actor and calendar_copies ? target_provider;
    select min(provider) into remaining_provider from public.meal_calendar_connections
      where account=actor and lower(btrim(email))=mailbox;
    insert into public.meal_calendar_invitees as i(meal_id,account,email,source)
      select m.meal_id,m.account,mailbox,coalesce(remaining_provider,'disconnected')
      from public.meal_plan_members m join public.meal_calendar_events e using(meal_id)
      where m.account=actor and e.account<>actor
      on conflict(meal_id,account,email) do update set source=excluded.source
        where i.source in (target_provider,'disconnected');
  end if;
  perform public.meal_calendar_enqueue_account(actor);
end $$;
revoke all on function public.meal_calendar_disconnect(text,text) from public,anon,authenticated;
grant execute on function public.meal_calendar_disconnect(text,text) to service_role;

create function public.meal_calendar_reconnect_invitees() returns trigger language plpgsql set search_path='' as $$
begin
  update public.meal_calendar_invitees set source=new.provider
    where account=new.account and email=lower(btrim(new.email)) and source='disconnected';
  return new;
end $$;
create trigger meal_calendar_reconnect after insert or update of account,email on public.meal_calendar_connections
  for each row execute function public.meal_calendar_reconnect_invitees();
revoke all on function public.meal_calendar_reconnect_invitees() from public,anon,authenticated;

-- A sign-in or reauthorization can change a mailbox before the worker has had
-- its first opportunity to inspect an existing event. Keep the former address
-- identifiable for that inspection. The event must confirm it was invited.
create function public.meal_calendar_stage_old_email() returns trigger language plpgsql set search_path='' as $$
begin
  insert into public.meal_calendar_invitees(meal_id,account,email,source)
    select m.meal_id,m.account,lower(btrim(old.email)),'legacy_candidate'
    from public.meal_plan_members m join public.meal_calendar_events e using(meal_id)
    where m.account=old.account and e.account<>old.account and e.event_id is not null
      and coalesce(e.payload_hash,'') not like 'v2:%'
    on conflict do nothing;
  return new;
end $$;
create trigger meal_calendar_stage_profile after update of email on public.meal_calendar_profiles
  for each row when (nullif(btrim(old.email),'') is not null and lower(btrim(old.email)) is distinct from lower(btrim(new.email)))
  execute function public.meal_calendar_stage_old_email();
create trigger meal_calendar_stage_connection after update of email on public.meal_calendar_connections
  for each row when (nullif(btrim(old.email),'') is not null and lower(btrim(old.email)) is distinct from lower(btrim(new.email)))
  execute function public.meal_calendar_stage_old_email();
revoke all on function public.meal_calendar_stage_old_email() from public,anon,authenticated;

create function public.meal_calendar_member_removed() returns trigger language plpgsql set search_path='' as $$
begin
  -- A guest can leave before the first upgraded sync. Capture only plan-scoped
  -- hashes while their known mailbox rows are still available. The worker clears
  -- these hints once it has classified the legacy organizer-event attendees.
  -- A link has already moved all three sets of rows before removing the alias.
  update public.meal_calendar_events e set departed_attendee_hashes=array(
    select h from unnest(e.departed_attendee_hashes) hashes(h)
    union
    select encode(sha256(convert_to(old.meal_id::text||'/'||lower(btrim(a.email)), 'UTF8')),'hex') from (
      select email from public.meal_calendar_profiles where account=old.account
      union select email from public.meal_calendar_connections where account=old.account
      union select email from public.meal_calendar_invitees where meal_id=old.meal_id and account=old.account
    ) a where nullif(btrim(a.email),'') is not null
    order by 1)
  where e.meal_id=old.meal_id and e.account<>old.account and e.event_id is not null and coalesce(e.payload_hash,'') not like 'v2:%';
  perform public.meal_calendar_enqueue(old.meal_id);
  return old;
end $$;
create trigger meal_calendar_member_left before delete on public.meal_plan_members
  for each row execute function public.meal_calendar_member_removed();
revoke all on function public.meal_calendar_member_removed() from public,anon,authenticated;

create or replace function public.meal_calendar_link_records() returns trigger language plpgsql set search_path='' as $$
declare old_actor text:='microsoft:'||new.microsoft_sub;
begin
  -- The old event format had no per-guest history. Stage addresses the merge
  -- could make unidentifiable; sync promotes only actual attendees to 'linked'.
  insert into public.meal_calendar_invitees(meal_id,account,email,source)
    select m.meal_id,old_actor,lower(btrim(a.email)),'legacy_candidate'
    from public.meal_plan_members m join public.meal_calendar_events e using(meal_id)
    cross join (
      select p.email from public.meal_calendar_profiles p where p.account=old_actor
      union
      select c.email from public.meal_calendar_connections c
        join public.meal_calendar_connections dest on dest.provider=c.provider and dest.account=new.google_sub
        where c.account=old_actor
    ) a
    where m.account=old_actor and e.account<>old_actor and e.event_id is not null
      and coalesce(e.payload_hash,'') not like 'v2:%' and nullif(btrim(a.email),'') is not null
    on conflict do nothing;

  -- If two accounts connected the same provider, the original link flow keeps
  -- the destination connection. Its different mailbox cannot speak for the
  -- already invited one, so that address stays until the guest leaves.
  update public.meal_calendar_invitees i set source='linked'
    from public.meal_calendar_connections a join public.meal_calendar_connections b on b.provider=a.provider
    where i.account=old_actor and a.account=old_actor and b.account=new.google_sub and i.source=a.provider
      and i.email<>lower(btrim(b.email));
  insert into public.meal_calendar_invitees as dest(meal_id,account,email,source,invited_at)
    select meal_id,new.google_sub,email,source,invited_at from public.meal_calendar_invitees where account=old_actor
    on conflict(meal_id,account,email) do update set invited_at=least(dest.invited_at,excluded.invited_at),
      source=case when dest.source in ('profile','linked') then dest.source
                  when excluded.source in ('profile','linked') then excluded.source
                  when dest.source in ('google','microsoft') then dest.source
                  when excluded.source in ('google','microsoft') then excluded.source
                  when 'legacy_candidate' in (dest.source,excluded.source) then 'legacy_candidate'
                  else 'disconnected' end;
  delete from public.meal_calendar_invitees where account=old_actor;
  insert into public.meal_calendar_legacy_attendees(meal_id,account,attendee_hash)
    select meal_id,new.google_sub,attendee_hash from public.meal_calendar_legacy_attendees where account=old_actor
    on conflict do nothing;
  delete from public.meal_calendar_legacy_attendees where account=old_actor;

  insert into public.meal_calendar_profiles(account,email,preferred_provider)
    select new.google_sub,email,preferred_provider from public.meal_calendar_profiles where account=old_actor
    on conflict(account) do nothing;
  delete from public.meal_calendar_profiles where account=old_actor;
  -- Prefer an already-connected destination provider if both accounts connected it.
  delete from public.meal_calendar_connections a where a.account=old_actor and exists
    (select 1 from public.meal_calendar_connections b where b.account=new.google_sub and b.provider=a.provider);
  update public.meal_calendar_connections set account=new.google_sub where account=old_actor;
  update public.meal_calendar_invitees i set source=c.provider from public.meal_calendar_connections c
    where i.account=new.google_sub and c.account=new.google_sub and i.email=lower(btrim(c.email)) and i.source='disconnected';
  update public.meal_calendar_events set account=new.google_sub where account=old_actor;
  update public.meal_calendar_replies b set calendar_copies=a.calendar_copies || b.calendar_copies
    from public.meal_calendar_replies a where a.account=old_actor and b.account=new.google_sub and b.meal_id=a.meal_id;
  delete from public.meal_calendar_replies a where a.account=old_actor and exists
    (select 1 from public.meal_calendar_replies b where b.account=new.google_sub and b.meal_id=a.meal_id);
  update public.meal_calendar_replies set account=new.google_sub where account=old_actor;
  update public.meal_calendar_oauth_states set account=new.google_sub where account=old_actor;

  -- The membership and ownership merge follows this trigger in the same
  -- transaction. Include both identities while both sets of rows still exist.
  perform public.meal_calendar_enqueue(d.id) from (
    select id from public.meal_plans where owner in (old_actor,new.google_sub)
    union select meal_id from public.meal_plan_members where account in (old_actor,new.google_sub)
  ) d order by d.id;
  return new;
end $$;
