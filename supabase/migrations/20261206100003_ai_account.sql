-- Preserve the previous social action's admission checks, versions, errors and
-- response. Each observer runs in its own subtransaction so failure only
-- discards the observation. Removed item details are read before deletion.
alter function public.meal_social_action(text,text,text,jsonb) rename to meal_social_before_ai_signals;
create function public.meal_social_action(actor text,actor_name text,operation text,payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; observe boolean:=false; who text; old_name text; old_place_id text; item record;
begin
  if operation in ('list-save','list-remove','lists-import') then
    begin
      who:=public.dinner_social_actor(actor);
      observe:=public.ai_learning(who);
      if observe then
        perform public.dinner_social_lock();
        who:=public.dinner_social_actor(actor);
        observe:=public.ai_learning(who);
        if operation='list-remove' then
          select i.name,i.place_id into old_name,old_place_id from public.meal_place_list_items i
            join public.meal_place_lists l on l.id=i.list_id where l.owner_account=who
            and l.id=(payload->>'id')::uuid and i.id=(payload->>'itemId')::uuid;
        elsif operation='lists-import' then
          observe:=observe and not exists(select 1 from public.meal_place_list_imports where owner_account=who
            and import_id=(payload->>'importId')::uuid);
        end if;
      end if;
    exception when others then observe:=false;
    end;
  end if;
  result:=public.meal_social_before_ai_signals(actor,actor_name,operation,payload);
  if observe and not (result ? 'error') then
    begin
      if operation='list-remove' then
        perform public.ai_signal(who,'list-remove',null,old_name,old_place_id);
      elsif operation='list-save' then
        perform public.ai_signal(who,case when payload->'guideHeart'='true' then 'guide-heart' else 'list-save' end,
          null,payload->'place'->>'name',payload->'place'->>'placeId');
      elsif operation='lists-import' then
        -- Use the validated, persisted item (the import can merge an existing
        -- name/location and retain a different place ID). A replay is skipped.
        for item in select distinct i.id,i.name,i.place_id from jsonb_array_elements(payload->'lists') src
          cross join lateral jsonb_array_elements(src->'places') place
          join public.meal_place_lists l on l.owner_account=who and lower(l.name)=lower(btrim(src->>'name'))
          join public.meal_place_list_items i on i.list_id=l.id and lower(i.name)=lower(btrim(place->>'name'))
            and lower(i.location)=lower(coalesce(place->>'location','')) loop
          perform public.ai_signal(who,'list-save',null,item.name,item.place_id);
        end loop;
      end if;
    exception when others then null;
    end;
  end if;
  return result;
end $$;

-- Consent and learning choices travel with a verified account link. Where
-- both identities already made a choice, preserve the more private setting.
create function public.ai_rekey() returns trigger
language plpgsql security definer set search_path='' as $$
declare alias text:='microsoft:'||new.microsoft_sub;
begin
  perform public.dinner_social_lock();
  insert into public.ai_consent as c(account,status,provider,consent_version,updated_at)
    select new.google_sub,status,provider,consent_version,updated_at from public.ai_consent where account=alias
    on conflict(account) do update set status=case when excluded.status='declined' then 'declined' else c.status end,
      updated_at=greatest(c.updated_at,excluded.updated_at);
  delete from public.ai_consent where account=alias;
  insert into public.ai_profile_settings as s(account,learning_enabled,updated_at)
    select new.google_sub,learning_enabled,updated_at from public.ai_profile_settings where account=alias
    on conflict(account) do update set learning_enabled=s.learning_enabled and excluded.learning_enabled,
      updated_at=greatest(s.updated_at,excluded.updated_at);
  delete from public.ai_profile_settings where account=alias;
  update public.taste_events set account=new.google_sub where account=alias;
  update public.ai_requests set account=new.google_sub where account=alias;
  insert into public.ai_recommendations as r(account,meal_id,place_name,place_id,status,updated_at)
    select new.google_sub,meal_id,place_name,place_id,status,updated_at from public.ai_recommendations where account=alias
    on conflict(account,meal_id,lower(place_name),coalesce(place_id,'')) do update set
      status=case when 'chosen' in (r.status,excluded.status) then 'chosen'
        when 'dismissed' in (r.status,excluded.status) then 'dismissed' else 'shown' end,
      updated_at=greatest(r.updated_at,excluded.updated_at);
  delete from public.ai_recommendations where account=alias;
  update public.ai_feature_flags set allowed_accounts=array_remove(allowed_accounts,alias)||
    case when new.google_sub=any(allowed_accounts) then '{}'::text[] else array[new.google_sub] end
    where alias=any(allowed_accounts);
  return new;
end $$;
create trigger ai_rekey after insert on public.meal_microsoft_links for each row execute function public.ai_rekey();

-- Resolve aliases before the existing deletion unlinks them. All erasure is
-- in the same transaction and runs only after the existing session guard.
alter function public.meal_delete_account(text,boolean,text) rename to meal_delete_account_before_ai;
-- The previous body explicitly qualifies its microsoft argument with the
-- implicit PL/pgSQL function-block label, which changes on rename. Rebind
-- just this reference without copying the existing erasure implementation.
do $$
declare definition text:=pg_get_functiondef('public.meal_delete_account_before_ai(text,boolean,text)'::regprocedure);
begin
  execute replace(definition,'s.microsoft=meal_delete_account.microsoft','s.microsoft=meal_delete_account_before_ai.microsoft');
end $$;
create function public.meal_delete_account(actor text,microsoft boolean,session_digest text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare identities text[]; google_id text; ms_id text; result jsonb;
begin
  if nullif(btrim(actor),'') is null or actor like 'deleted:%' or microsoft is null or length(actor)>255 then return '{"error":"unavailable"}'; end if;
  perform public.dinner_social_lock();
  if microsoft then
    ms_id:=actor;
    select google_sub into google_id from public.meal_microsoft_links where microsoft_sub=actor;
  else
    google_id:=actor;
    select microsoft_sub into ms_id from public.meal_microsoft_links where google_sub=actor;
  end if;
  identities:=array_remove(array[google_id,'microsoft:'||ms_id],null);
  result:=public.meal_delete_account_before_ai(actor,microsoft,session_digest);
  if result='{"ok":true}'::jsonb then
    delete from public.ai_consent where account=any(identities);
    delete from public.ai_profile_settings where account=any(identities);
    delete from public.taste_events where account=any(identities);
    delete from public.ai_requests where account=any(identities);
    delete from public.ai_recommendations where account=any(identities);
    update public.ai_feature_flags f set allowed_accounts=array(select a from unnest(f.allowed_accounts) a where not a=any(identities))
      where f.allowed_accounts && identities;
  end if;
  return result;
end $$;

revoke all on function public.meal_social_action(text,text,text,jsonb),public.meal_social_before_ai_signals(text,text,text,jsonb),
  public.ai_rekey(),public.meal_delete_account_before_ai(text,boolean,text),public.meal_delete_account(text,boolean,text)
  from public,anon,authenticated;
grant execute on function public.meal_social_action(text,text,text,jsonb),public.meal_social_before_ai_signals(text,text,text,jsonb),
  public.ai_rekey(),public.meal_delete_account_before_ai(text,boolean,text),public.meal_delete_account(text,boolean,text)
  to service_role;
