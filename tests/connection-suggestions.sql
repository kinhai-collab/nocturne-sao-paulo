-- The runner wraps this fixture in a transaction and always rolls it back.
create function pg_temp.check_suggestion(ok boolean, label text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'Suggestion assertion: %',label; end if; end $$;
create function pg_temp.suggest(who text, op text default 'suggestions-list', body jsonb default '{}') returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r:=public.meal_social_action(who,'Display',op,body);
  perform pg_temp.check_suggestion(r::text !~ 'private-|microsoft:|PRIVATE_|response|attendance|calendar|ballot', 'response privacy: '||r::text);
  if op='suggestions-list' then
    perform pg_temp.check_suggestion(not exists(select 1 from jsonb_array_elements(r) v
      where (select array_agg(k order by k) from jsonb_object_keys(v) k)<>array['id','name']), 'id/name projection');
  end if;
  return r;
end $$;

do $$
declare meal uuid; cancelled uuid; c uuid; cb uuid; r jsonb; before_list jsonb; confirm1 jsonb; confirm2 jsonb;
begin
  insert into public.meal_plans(owner,details) values('private-host',
    '{"hostName":"Host","responses":"PRIVATE_RESPONSE","attending":["PRIVATE_ATTENDANCE"],"times":["PRIVATE_TIME"]}') returning id into meal;
  insert into public.meal_plan_members(meal_id,account,display_name,response) values
    (meal,'private-ana','Ana',null),(meal,'private-ben','Ben','{"answers":["PRIVATE_ANSWER"],"attendance":"PRIVATE_ATTENDANCE"}');
  r:=pg_temp.suggest('private-host');
  perform pg_temp.check_suggestion(jsonb_array_length(r)=2 and r->0->>'name'='Ana' and r->1->>'name'='Ben','host suggestions ordered');
  c:=(r->0->>'id')::uuid; cb:=(r->1->>'id')::uuid;
  perform pg_temp.check_suggestion(jsonb_array_length(pg_temp.suggest('private-ana'))=1,'null-response guest sees host');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-ana')->0->>'name'='Host','historical host name');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connections where account_a='private-ana' and account_b='private-ben'),'no guest/guest');
  update public.meal_plan_members set response='{"answers":[false],"attendance":false}' where meal_id=meal;
  perform pg_temp.check_suggestion(pg_temp.suggest('private-host')=r,'answers irrelevant');
  before_list:=pg_temp.suggest('private-host');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-third')='[]','only own list');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-third','suggestion-confirm',jsonb_build_object('id',c))='{"ok":true}','foreign confirm neutral');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-third','suggestion-dismiss',jsonb_build_object('id',c))='{"ok":true}','foreign dismiss neutral');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-host')=before_list and
    (select acknowledged_a_at is null and acknowledged_b_at is null from public.dinner_connections where id=c),'foreign commands no effect');
  confirm1:=pg_temp.suggest('private-ana','suggestion-confirm',jsonb_build_object('id',c));
  perform pg_temp.check_suggestion(confirm1='{"ok":true}' and (select state='pending' from public.dinner_connections where id=c),'one ack pending');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-ana')='[]' and pg_temp.suggest('private-ana','connections-list')='[]','one ack hidden and inactive');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-host')=before_list,'peer ack never disclosed');
  confirm2:=pg_temp.suggest('private-host','suggestion-confirm',jsonb_build_object('id',c));
  perform pg_temp.check_suggestion(confirm2=confirm1 and (select state='active' from public.dinner_connections where id=c),'both ack active neutral');
  perform pg_temp.check_suggestion(jsonb_array_length(pg_temp.suggest('private-ana','connections-list'))=1,'active in connections');
  perform pg_temp.check_suggestion((select count(*)=2 from public.dinner_social_limits where kind='connection' and used=1),'both activation quotas');
  before_list:=pg_temp.suggest('private-host');
  perform pg_temp.suggest('private-ben','suggestion-dismiss',jsonb_build_object('id',cb));
  perform pg_temp.check_suggestion(pg_temp.suggest('private-ben')='[]' and pg_temp.suggest('private-host')=before_list,'dismiss local only');
  perform pg_temp.suggest('private-host','suggestion-confirm',jsonb_build_object('id',cb));
  perform pg_temp.suggest('private-ben','suggestion-confirm',jsonb_build_object('id',cb));
  perform pg_temp.check_suggestion((select state='pending' from public.dinner_connections where id=cb),'dismissed cannot activate');
  -- Dismissed pairs cannot be regenerated, even after repeated listings.
  perform pg_temp.suggest('private-host');
  perform pg_temp.check_suggestion((select count(*)=1 from public.dinner_connection_suggestions where connection_id=cb),'dismiss tombstone');
  insert into public.meal_plans(owner,details) values('private-cancel-host','{"cancelled":true}') returning id into cancelled;
  insert into public.meal_plan_members values(cancelled,'private-cancel-guest','Cancelled',null);
  perform pg_temp.check_suggestion(pg_temp.suggest('private-cancel-host')='[]' and pg_temp.suggest('private-cancel-guest')='[]','cancelled excluded');
end $$;

-- Canonicalize history before deduplication and before excluding self pairs.
do $$
declare meal uuid; r jsonb;
begin
  insert into public.meal_microsoft_links values('history-ms','private-google');
  insert into public.meal_plans(owner,details) values('private-alias-host','{}') returning id into meal;
  insert into public.meal_plan_members values(meal,'microsoft:history-ms','Alias',null),(meal,'private-google','Google',null);
  r:=pg_temp.suggest('private-alias-host');
  perform pg_temp.check_suggestion(jsonb_array_length(r)=1,'history aliases deduplicate');
  perform pg_temp.check_suggestion(pg_temp.suggest('microsoft:history-ms')=pg_temp.suggest('private-google'),'stale alias caller canonicalized');
  insert into public.meal_plans(owner,details) values('microsoft:history-ms','{}') returning id into meal;
  insert into public.meal_plan_members values(meal,'private-google','Self alias',null);
  perform pg_temp.suggest('private-google');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connections where account_a=account_b),'self alias excluded');
  perform pg_temp.check_suggestion((select count(*)=1 from public.dinner_connections where 'private-google' in(account_a,account_b)),'no self suggestion');
end $$;

do $$
declare meal uuid; c uuid; r jsonb; peer text; st text;
begin
  insert into public.meal_plans(owner,details) values('private-exclude-host','{}') returning id into meal;
  foreach st in array array['active','removed','pending'] loop
    peer:='private-existing-'||st;
    insert into public.meal_plan_members values(meal,peer,'Existing',null);
    insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
      values(least(peer,'private-exclude-host'),greatest(peer,'private-exclude-host'),'Existing','Host',st);
  end loop;
  insert into public.meal_plan_members values(meal,'private-blocked-a','Blocked',null),(meal,'private-blocked-b','Blocked',null);
  insert into public.dinner_blocks values('private-exclude-host','private-blocked-a',now()),('private-blocked-b','private-exclude-host',now());
  perform pg_temp.check_suggestion(pg_temp.suggest('private-exclude-host')='[]','all existing states and bilateral blocks excluded');
  insert into public.meal_plan_members values(meal,'private-to-remove','Remove',null),(meal,'private-to-block','Block',null);
  r:=pg_temp.suggest('private-exclude-host');
  for c in select (v->>'id')::uuid from jsonb_array_elements(r) v loop
    perform pg_temp.suggest('private-exclude-host',case when c=(r->0->>'id')::uuid then 'connection-remove' else 'block' end,jsonb_build_object('id',c));
  end loop;
  perform pg_temp.check_suggestion(pg_temp.suggest('private-exclude-host')='[]','pending remove/block and never resurrect');
  -- Opt-out erases both directions, including bookkeeping, but leaves active rows.
  insert into public.meal_plans(owner,details) values('private-opt-person','{}') returning id into meal;
  insert into public.meal_plan_members values(meal,'private-opt-guest','Guest',null);
  insert into public.meal_plans(owner,details) values('private-opt-host','{}') returning id into meal;
  insert into public.meal_plan_members values(meal,'private-opt-person','Person',null);
  perform pg_temp.suggest('private-opt-person');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-opt-person','suggestions-status')='{"optedOut":false}','default opt in');
  perform pg_temp.suggest('private-opt-person','suggestions-opt-out');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-opt-person','suggestions-status')='{"optedOut":true}','own opt out status');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connections where 'private-opt-person' in(account_a,account_b)),'pending both directions erased');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connection_suggestions s left join public.dinner_connections c on c.id=s.connection_id where c.id is null),'bookkeeping cascaded');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-opt-person')='[]' and pg_temp.suggest('private-opt-host')='[]'
    and pg_temp.suggest('private-opt-guest')='[]','either endpoint optout prevents generation');
  perform pg_temp.suggest('private-opt-person','suggestions-opt-in');
  perform pg_temp.check_suggestion(jsonb_array_length(pg_temp.suggest('private-opt-person'))=2,'opt in allows future lazy generation');
end $$;

do $$
declare meal uuid; inv uuid; c uuid; r jsonb;
begin
  insert into public.meal_plans(owner,details) values('private-exp-host','{}') returning id,invite into meal,inv;
  insert into public.meal_plan_members values(meal,'private-exp-guest','Guest',null);
  r:=pg_temp.suggest('private-exp-host'); c:=(r->0->>'id')::uuid;
  perform pg_temp.check_suggestion((select expires_at-created_at=interval '90 days' from public.dinner_connection_suggestions where connection_id=c),'90 day lifetime');
  update public.dinner_connection_suggestions set created_at=now()-interval '90 days',expires_at=now() where connection_id=c;
  perform pg_temp.suggest('private-exp-host','suggestion-confirm',jsonb_build_object('id',c));
  perform pg_temp.suggest('private-exp-guest','suggestion-confirm',jsonb_build_object('id',c));
  perform pg_temp.check_suggestion(pg_temp.suggest('private-exp-host')='[]' and pg_temp.suggest('private-exp-guest')='[]','expiry both hidden');
  perform pg_temp.check_suggestion((select state='pending' and acknowledged_a_at is null and acknowledged_b_at is null from public.dinner_connections where id=c) and
    exists(select 1 from public.dinner_connection_suggestions where connection_id=c),'expiry tombstone retained');
  perform pg_temp.suggest('private-exp-host','suggestions-opt-out');
  perform pg_temp.suggest('private-exp-host','suggestions-opt-in');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-exp-host')='[]' and pg_temp.suggest('private-exp-guest')='[]','expired pair stays suppressed after optin');
  r:=public.meal_planner_action('private-exp-guest','Guest','join',jsonb_build_object('invite',inv));
  perform pg_temp.check_suggestion(r->'connected'='false'::jsonb and (select state='pending' from public.dinner_connections where id=c),'undisclosed join preserves expiry tombstone');
  r:=public.meal_planner_action('private-exp-guest','Guest','join',jsonb_build_object('invite',inv,'connect',1));
  perform pg_temp.check_suggestion(r->'connected'='true'::jsonb and (select state='active' from public.dinner_connections where id=c),'disclosed join activates expired suggestion');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connection_suggestions where connection_id=c),'expired join clears bookkeeping');
  perform pg_temp.check_suggestion((select count(*)=2 and min(used)=1 and max(used)=1 from public.dinner_social_limits
    where account in('private-exp-host','private-exp-guest') and kind='connection'),'expired join charges both quotas once');
  insert into public.meal_plans(owner,details) values('private-join-host','{}') returning id,invite into meal,inv;
  insert into public.meal_plan_members values(meal,'private-join-guest','Guest',null);
  r:=pg_temp.suggest('private-join-host'); c:=(r->0->>'id')::uuid;
  r:=public.meal_planner_action('private-join-guest','Guest','join',jsonb_build_object('invite',inv));
  perform pg_temp.check_suggestion(r->'connected'='false'::jsonb and (select state='pending' from public.dinner_connections where id=c),'undisclosed join stays pending');
  perform pg_temp.suggest('private-join-host','suggestion-dismiss',jsonb_build_object('id',c));
  r:=public.meal_planner_action('private-join-guest','Guest','join',jsonb_build_object('invite',inv,'connect',1));
  perform pg_temp.check_suggestion(r->'connected'='true'::jsonb and (select state='active' from public.dinner_connections where id=c),'disclosed join supersedes pending history');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connection_suggestions where connection_id=c),'join clears bookkeeping');
end $$;

-- Both endpoints can acknowledge while quotas are full, without leaking activation.
do $$
declare meal uuid; c uuid; r jsonb; b timestamptz:=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC';
begin
  insert into public.meal_plans(owner,details) values('private-quota-host','{}') returning id into meal;
  insert into public.meal_plan_members values(meal,'private-quota-guest','Guest',null);
  r:=pg_temp.suggest('private-quota-host'); c:=(r->0->>'id')::uuid;
  insert into public.dinner_social_limits values('private-quota-host','connection',b,20);
  perform pg_temp.suggest('private-quota-host','suggestion-confirm',jsonb_build_object('id',c));
  perform pg_temp.check_suggestion(pg_temp.suggest('private-quota-guest','suggestion-confirm',jsonb_build_object('id',c))='{"ok":true}','quota confirm neutral');
  perform pg_temp.check_suggestion((select state='pending' and acknowledged_a_at is not null and acknowledged_b_at is not null from public.dinner_connections where id=c),'full quota keeps both acks pending');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_social_limits where account='private-quota-guest' and kind='connection'),'no partial quota consumption');
  update public.dinner_social_limits set used=19 where account='private-quota-host';
  perform pg_temp.suggest('private-quota-host');
  perform pg_temp.check_suggestion((select state='active' from public.dinner_connections where id=c),'list retries quota activation');
end $$;

-- Trigger ordering must preserve bookkeeping across duplicate merges and reversals.
do $$
declare old_id uuid; new_id uuid; flip_id uuid; meal uuid; r jsonb;
begin
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state,acknowledged_a_at)
    values('microsoft:suggestion-ms','private-z-peer','MS','Peer','pending',now()) returning id into old_id;
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state,acknowledged_a_at)
    values('a-google-suggestion','private-z-peer','Google','Peer','pending',now()) returning id into new_id;
  insert into public.dinner_connection_suggestions(connection_id,expires_at,dismissed_a_at) values(old_id,now()+interval '5 days',now());
  insert into public.dinner_connection_suggestions(connection_id) values(new_id);
  insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
    values('b-peer','microsoft:suggestion-ms','Peer','MS','pending') returning id into flip_id;
  insert into public.dinner_connection_suggestions(connection_id,dismissed_b_at) values(flip_id,now());
  insert into public.meal_microsoft_links values('suggestion-ms','a-google-suggestion');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connection_suggestions where connection_id=old_id),'duplicate bookkeeping rekey');
  perform pg_temp.check_suggestion((select dismissed_a_at is not null and expires_at=now()+interval '5 days' from public.dinner_connection_suggestions where connection_id=new_id),'strict dismissal and expiry merge');
  perform pg_temp.check_suggestion((select dismissed_a_at is not null and dismissed_b_at is null from public.dinner_connection_suggestions where connection_id=flip_id),'reversed dismissal orientation');
  perform pg_temp.check_suggestion(pg_temp.suggest('microsoft:suggestion-ms')='[]','alias keeps own dismissals');
  perform pg_temp.suggest('private-z-peer','suggestion-confirm',jsonb_build_object('id',new_id));
  perform pg_temp.check_suggestion((select state='pending' from public.dinner_connections where id=new_id),'merged dismissal prevents activation');
  -- Opted-out alias wins over canonical pending suggestions, and optout is re-keyed.
  insert into public.dinner_suggestion_optouts(account) values('microsoft:optout-ms');
  insert into public.meal_plans(owner,details) values('private-opt-canonical','{}') returning id into meal;
  insert into public.meal_plan_members values(meal,'private-opt-peer','Peer',null);
  perform pg_temp.suggest('private-opt-canonical');
  insert into public.meal_microsoft_links values('optout-ms','private-opt-canonical');
  perform pg_temp.check_suggestion(pg_temp.suggest('microsoft:optout-ms','suggestions-status')='{"optedOut":true}' and
    not exists(select 1 from public.dinner_suggestion_optouts where account='microsoft:optout-ms'),'optout rekey');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-opt-canonical')='[]' and
    not exists(select 1 from public.dinner_connections where 'private-opt-canonical' in(account_a,account_b)),'optout wins pending merge');
end $$;

-- Dismissal suppresses suggestions across opt-out/opt-in but is not removal.
do $$
declare meal uuid; inv uuid; c uuid; r jsonb;
begin
  insert into public.meal_plans(owner,details) values('private-dismiss-host','{}') returning id,invite into meal,inv;
  insert into public.meal_plan_members values(meal,'private-dismiss-guest','Guest',null);
  r:=pg_temp.suggest('private-dismiss-host'); c:=(r->0->>'id')::uuid;
  perform pg_temp.suggest('private-dismiss-guest','suggestion-dismiss',jsonb_build_object('id',c));
  perform pg_temp.suggest('private-dismiss-host','suggestions-opt-out');
  perform pg_temp.check_suggestion((select state='pending' from public.dinner_connections where id=c) and
    exists(select 1 from public.dinner_connection_suggestions where connection_id=c and dismissed_a_at is not null),'optout retains dismissed pending tombstone');
  perform pg_temp.suggest('private-dismiss-host','suggestions-opt-in');
  perform pg_temp.check_suggestion(pg_temp.suggest('private-dismiss-host')='[]' and pg_temp.suggest('private-dismiss-guest')='[]','optin never regenerates dismissed pair');
  r:=public.meal_planner_action('private-dismiss-guest','Guest','join',jsonb_build_object('invite',inv));
  perform pg_temp.check_suggestion(r->'connected'='false'::jsonb and (select state='pending' from public.dinner_connections where id=c),'undisclosed join preserves dismissal');
  -- Opting out again must not block independent disclosed join consent.
  perform pg_temp.suggest('private-dismiss-host','suggestions-opt-out');
  r:=public.meal_planner_action('private-dismiss-guest','Guest','join',jsonb_build_object('invite',inv,'connect',1));
  perform pg_temp.check_suggestion(r->'connected'='true'::jsonb and (select state='active' from public.dinner_connections where id=c),'disclosed join activates opted-out dismissed pair');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connection_suggestions where connection_id=c),'dismissed join clears bookkeeping');
end $$;

-- Explicit remove/block on pending suggestions is permanent, even after unblock.
do $$
declare meal uuid; inv uuid; c uuid; r jsonb; op text; host text; guest text;
begin
  foreach op in array array['connection-remove','block'] loop
    host:='private-explicit-host-'||op; guest:='private-explicit-guest-'||op;
    insert into public.meal_plans(owner,details) values(host,'{}') returning id,invite into meal,inv;
    insert into public.meal_plan_members values(meal,guest,'Guest',null);
    r:=pg_temp.suggest(host); c:=(r->0->>'id')::uuid;
    perform pg_temp.suggest(guest,op,jsonb_build_object('id',c));
    perform pg_temp.check_suggestion((select state='removed' from public.dinner_connections where id=c),'pending '||op||' is removal');
    r:=public.meal_planner_action(guest,'Guest','join',jsonb_build_object('invite',inv,'connect',1));
    perform pg_temp.check_suggestion(r->'connected'='false'::jsonb and (select state='removed' from public.dinner_connections where id=c),'disclosed join never revives '||op);
    if op='block' then
      perform pg_temp.suggest(guest,'unblock',jsonb_build_object('id',c));
      r:=public.meal_planner_action(guest,'Guest','join',jsonb_build_object('invite',inv,'connect',1));
      perform pg_temp.check_suggestion(r->'connected'='false'::jsonb and (select state='removed' from public.dinner_connections where id=c),'unblocked pending removal stays removed');
    end if;
    perform pg_temp.check_suggestion(pg_temp.suggest(host)='[]' and pg_temp.suggest(guest)='[]','removed pending pair stays suppressed');
    perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_social_limits where account in(host,guest) and kind='connection'),'removed join consumes no connection quota');
  end loop;
end $$;

-- Failed disclosed activation preserves tombstones and cannot consume half a quota.
do $$
declare meal uuid; inv uuid; c uuid; r jsonb; mode text; host text; guest text; limited text; peer text;
  b timestamptz:=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC';
begin
  foreach mode in array array['expired','dismissed'] loop
    host:='private-tomb-quota-host-'||mode; guest:='private-tomb-quota-guest-'||mode;
    insert into public.meal_plans(owner,details) values(host,'{}') returning id,invite into meal,inv;
    insert into public.meal_plan_members values(meal,guest,'Guest',null);
    r:=pg_temp.suggest(host); c:=(r->0->>'id')::uuid;
    if mode='expired' then
      update public.dinner_connection_suggestions set expires_at=now() where connection_id=c;
      limited:=host; peer:=guest;
    else
      perform pg_temp.suggest(guest,'suggestion-dismiss',jsonb_build_object('id',c));
      perform pg_temp.suggest(host,'suggestion-confirm',jsonb_build_object('id',c));
      perform pg_temp.suggest(guest,'suggestion-confirm',jsonb_build_object('id',c));
      limited:=guest; peer:=host;
    end if;
    insert into public.dinner_social_limits values(limited,'connection',b,20);
    r:=public.meal_planner_action(guest,'Guest','join',jsonb_build_object('invite',inv,'connect',1));
    perform pg_temp.check_suggestion(r->'connected'='false'::jsonb and
      (select state='pending' and acknowledged_a_at is null and acknowledged_b_at is null from public.dinner_connections where id=c),'full quota preserves '||mode||' tombstone and acks');
    perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_social_limits where account=peer and kind='connection'),'no partial quota on '||mode||' join');
    perform pg_temp.check_suggestion(pg_temp.suggest(guest)='[]' and pg_temp.suggest(host,'connections-list')='[]'
      and pg_temp.suggest(host,'blocks-list')='[]' and pg_temp.suggest(host,'groups-list')='[]'
      and pg_temp.suggest(host,'targets-list',jsonb_build_object('mealId',meal))='[]','tombstone hidden from lists');
    perform pg_temp.check_suggestion(public.dinner_selection(host,jsonb_build_array(c)) is null
      and public.dinner_selection(host,jsonb_build_array(c),'[]',true) is null,'tombstone unavailable for targets and groups');
    -- An existing member can retry a join while blocked, but cannot connect.
    insert into public.dinner_blocks values(peer,limited,now());
    update public.dinner_social_limits set used=19 where account=limited and kind='connection';
    r:=public.meal_planner_action(guest,'Guest','join',jsonb_build_object('invite',inv,'connect',1));
    perform pg_temp.check_suggestion(r->'connected'='false'::jsonb and (select state='pending' from public.dinner_connections where id=c),'block prevents '||mode||' join activation');
    delete from public.dinner_blocks where blocker_account=peer and blocked_account=limited;
    perform pg_temp.check_suggestion(exists(select 1 from public.dinner_connection_suggestions where connection_id=c
      and (expires_at<=now() or dismissed_a_at is not null or dismissed_b_at is not null)),'failed join preserves suppression');
    r:=public.meal_planner_action(guest,'Guest','join',jsonb_build_object('invite',inv,'connect',1));
    perform pg_temp.check_suggestion(r->'connected'='true'::jsonb and (select state='active' from public.dinner_connections where id=c),'retry activates '||mode||' tombstone');
    perform pg_temp.check_suggestion((select used=20 from public.dinner_social_limits where account=limited and kind='connection')
      and (select used=1 from public.dinner_social_limits where account=peer and kind='connection'),'successful retry charges both quotas');
  end loop;
end $$;

-- Linking aliases retains tombstones through duplicate merges and opt-out re-key.
do $$
declare meal uuid; inv uuid; old_id uuid; new_id uuid; group_id uuid; target_meal uuid; r jsonb; mode text;
  ms text; alias_account text; canonical text; guest text;
begin
  foreach mode in array array['expired','dismissed'] loop
    ms:='tomb-rekey-'||mode; alias_account:='microsoft:'||ms;
    canonical:='a-tomb-rekey-'||mode; guest:='private-tomb-rekey-'||mode;
    insert into public.meal_plans(owner,details) values(alias_account,'{}') returning id,invite into meal,inv;
    insert into public.meal_plan_members values(meal,guest,'Guest',null);
    r:=pg_temp.suggest(alias_account); old_id:=(r->0->>'id')::uuid;
    insert into public.dinner_connections(account_a,account_b,name_a,name_b,state)
      values(canonical,guest,'Host','Guest','active') returning id into new_id;
    r:=pg_temp.suggest(canonical,'group-create','{"title":"Friends"}'); group_id:=(r->>'id')::uuid;
    perform pg_temp.suggest(canonical,'group-set-members',jsonb_build_object('id',group_id,'version',1,'members',jsonb_build_array(new_id)));
    insert into public.meal_plans(owner,details) values(canonical,'{}') returning id into target_meal;
    perform pg_temp.suggest(canonical,'targets-set',jsonb_build_object('mealId',target_meal,'targets',jsonb_build_array(new_id)));
    perform pg_temp.check_suggestion(jsonb_array_length(pg_temp.suggest(canonical,'groups-list')->0->'members')=1
      and jsonb_array_length(pg_temp.suggest(canonical,'targets-list',jsonb_build_object('mealId',target_meal)))=1,'active alias has group and target');
    if mode='expired' then
      update public.dinner_connection_suggestions set expires_at=now() where connection_id=old_id;
      insert into public.dinner_suggestion_optouts(account) values(canonical);
    else
      perform pg_temp.suggest(alias_account,'suggestion-dismiss',jsonb_build_object('id',old_id));
      perform pg_temp.suggest(guest,'suggestion-dismiss',jsonb_build_object('id',old_id));
      perform pg_temp.suggest(alias_account,'suggestions-opt-out');
    end if;
    insert into public.meal_microsoft_links values(ms,canonical);
    perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connections where id=old_id) and
      (select state='pending' from public.dinner_connections where id=new_id),'rekey keeps '||mode||' as pending');
    perform pg_temp.check_suggestion(exists(select 1 from public.dinner_connection_suggestions where connection_id=new_id
      and (expires_at<=now() or dismissed_a_at is not null or dismissed_b_at is not null)),'rekey preserves '||mode||' bookkeeping');
    perform pg_temp.check_suggestion(pg_temp.suggest(canonical,'groups-list')->0->'members'='[]'::jsonb
      and pg_temp.suggest(canonical,'targets-list',jsonb_build_object('mealId',target_meal))='[]','merged tombstone hidden from existing group and targets');
    perform pg_temp.suggest(canonical,'suggestions-opt-in');
    perform pg_temp.check_suggestion(pg_temp.suggest(alias_account)='[]' and pg_temp.suggest(guest)='[]','rekeyed '||mode||' never regenerated');
    r:=public.meal_planner_action(guest,'Guest','join',jsonb_build_object('invite',inv,'connect',1));
    perform pg_temp.check_suggestion(r->'connected'='true'::jsonb and (select state='active' from public.dinner_connections where id=new_id),'rekeyed '||mode||' disclosed join activates');
  end loop;
end $$;

-- Disclosed joins also canonicalize legacy host aliases, including self and blocks.
do $$
declare meal uuid; inv uuid; c uuid; r jsonb;
begin
  insert into public.meal_microsoft_links values('join-host-ms','private-join-google');
  insert into public.meal_plans(owner,details) values('microsoft:join-host-ms','{}') returning id,invite into meal,inv;
  insert into public.meal_plan_members values(meal,'private-join-alias-guest','Guest',null);
  r:=pg_temp.suggest('private-join-alias-guest'); c:=(r->0->>'id')::uuid;
  r:=public.meal_planner_action('private-join-alias-guest','Guest','join',jsonb_build_object('invite',inv,'connect',1));
  perform pg_temp.check_suggestion(r->'connected'='true'::jsonb and (select state='active' from public.dinner_connections where id=c),'alias host pending join activates');
  perform pg_temp.check_suggestion(not exists(select 1 from public.dinner_connections where 'microsoft:join-host-ms' in(account_a,account_b)),'alias join never creates second pair');
  r:=public.meal_planner_action('private-join-google','Host','join',jsonb_build_object('invite',inv,'connect',1));
  perform pg_temp.check_suggestion(r->'connected'='false'::jsonb,'alias self join creates no pair');
  insert into public.dinner_blocks values('private-join-google','private-join-blocked',now());
  r:=public.meal_planner_action('private-join-blocked','Blocked','join',jsonb_build_object('invite',inv,'connect',1));
  perform pg_temp.check_suggestion(r='{"error":"This invite is unavailable."}'::jsonb,'alias admission respects canonical block');
end $$;

-- Generation and response caps, service-only tables and command permissions.
do $$
declare meal uuid; r jsonb; n text;
begin
  insert into public.meal_plans(owner,details) values('private-bound-host','{}') returning id into meal;
  insert into public.meal_plan_members(meal_id,account,display_name)
    select meal,'private-bound-'||i,'Guest '||i from generate_series(1,260) i;
  r:=pg_temp.suggest('private-bound-host');
  perform pg_temp.check_suggestion(jsonb_array_length(r)=50,'50 generation cap');
  for i in 1..5 loop r:=pg_temp.suggest('private-bound-host'); end loop;
  perform pg_temp.check_suggestion(jsonb_array_length(r)=200 and
    (select count(*)=260 from public.dinner_connections where 'private-bound-host' in(account_a,account_b)),'200 response cap');
  foreach n in array array['dinner_connection_suggestions','dinner_suggestion_optouts'] loop
    perform pg_temp.check_suggestion((select relrowsecurity from pg_class where oid=('public.'||n)::regclass),'RLS enabled');
    perform pg_temp.check_suggestion(not has_table_privilege('anon','public.'||n,'select') and
      not has_table_privilege('authenticated','public.'||n,'select') and has_table_privilege('service_role','public.'||n,'select'),'table grants');
  end loop;
  perform pg_temp.check_suggestion(not has_function_privilege('authenticated','public.meal_social_action(text,text,text,jsonb)','execute') and
    not has_function_privilege('anon','public.dinner_suggestion_activate(uuid,boolean)','execute'),'function grants');
end $$;
