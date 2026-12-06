-- Enkai verifies its own identities. Only its service-role edge function
-- can obtain profile metadata, change a photo, or issue a signed URL.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
  values('avatars','avatars',false,153600,array['image/webp','image/jpeg'])
  on conflict(id) do update set public=false,file_size_limit=excluded.file_size_limit,
    allowed_mime_types=excluded.allowed_mime_types;
create policy enkai_avatars_server_only on storage.objects as restrictive for all to anon,authenticated
  using(bucket_id<>'avatars') with check(bucket_id<>'avatars');

create table public.meal_profiles (
  account text primary key,
  folder uuid not null unique default gen_random_uuid(),
  avatar_path text,
  provider_url text,
  signin_email_hash text check(signin_email_hash ~ '^[0-9a-f]{64}$'),
  gravatar_enabled boolean not null default false,
  avatar_source text generated always as (case when avatar_path is not null then 'upload'
    when provider_url is not null then 'provider' when gravatar_enabled and signin_email_hash is not null then 'gravatar'
    else 'initials' end) stored,
  bio text not null default '' check(char_length(bio)<=280),
  bio_edited boolean not null default false,
  show_bio boolean not null default false
);
-- Reserve a unique path before writing a blob. An expiry marks an unfinished
-- upload; an unowned path awaits physical removal through the Storage API.
create table public.meal_avatar_files (
  path text primary key,
  owner_account text,
  expires_at timestamptz,
  check(path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|webp)$'),
  check(owner_account is not null or expires_at is not null)
);
create index meal_avatar_files_owner on public.meal_avatar_files(owner_account);
create index meal_avatar_files_expiry on public.meal_avatar_files(expires_at) where expires_at is not null;
alter table public.meal_profiles enable row level security;
alter table public.meal_avatar_files enable row level security;
revoke all on public.meal_profiles,public.meal_avatar_files from public,anon,authenticated;

-- Internal projection for the edge signer. Never include an email, provider
-- subject or storage path in the client-facing projection.
create function public.meal_profile_projection(viewer text,subject text,display_name text)
returns jsonb language plpgsql stable set search_path='' as $$
declare p public.meal_profiles; own boolean:=viewer=subject;
begin
  if nullif(viewer,'') is null or nullif(subject,'') is null or not own and not exists(
    select 1 from public.dinner_connections where account_a=least(viewer,subject)
      and account_b=greatest(viewer,subject) and state='active'
      and not public.dinner_pair_blocked(viewer,subject)) then return null; end if;
  select * into p from public.meal_profiles where account=subject;
  return jsonb_build_object('name',case when nullif(btrim(display_name),'') is null or display_name like '%@%'
      then 'Enkai member' else left(btrim(display_name),100) end,
    'colorIndex',get_byte(sha256(convert_to(subject,'UTF8')),0)%8,
    'preferredSource',coalesce(p.avatar_source,'initials'),'path',p.avatar_path,'provider',p.provider_url,
    'gravatarHash',case when p.gravatar_enabled then p.signin_email_hash end,
    'bio',case when own or p.show_bio then coalesce(p.bio,'') else '' end)
    || case when own then jsonb_build_object('gravatarEnabled',coalesce(p.gravatar_enabled,false),
        'gravatarReady',p.signin_email_hash is not null,'showBio',coalesce(p.show_bio,false)) else '{}'::jsonb end;
end $$;

create function public.meal_profile_action(actor text,actor_name text,operation text,payload jsonb,session_digest text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare who text; result jsonb; old_path text; new_path text; directory uuid;
  unavailable constant jsonb:='{"error":"Profile unavailable."}';
begin
  perform public.dinner_social_lock();
  who:=public.dinner_social_actor(actor);
  if nullif(btrim(who),'') is null then return unavailable; end if;
  if session_digest is not null and not exists(select 1 from public.meal_remembered_sessions s
    where s.token_hash=session_digest and s.expires_at>clock_timestamp() and
      public.dinner_social_actor(case when s.microsoft then 'microsoft:'||s.account else s.account end)=who)
    then return unavailable; end if;

  if operation in ('connection','list') then
    select coalesce(jsonb_object_agg(c.id::text,public.meal_profile_projection(who,
      case when c.account_a=who then c.account_b else c.account_a end,
      case when c.account_a=who then c.name_b else c.name_a end)),'{}') into result
      from public.dinner_connections c where c.id in
        (select value::uuid from jsonb_array_elements_text(payload->'ids'))
        and who in(c.account_a,c.account_b) and c.state='active' and not public.dinner_pair_blocked(c.account_a,c.account_b);
    if operation='list' then return jsonb_build_object('profiles',result); end if;
    result:=result->(payload->'ids'->>0);
    if result is null then return unavailable; end if;
    return jsonb_build_object('profile',result);
  elsif operation='provider' then
    -- A detached capture may reach this lock after account deletion.
    if session_digest is null and not exists(select 1 from public.meal_microsoft_links l
      where l.microsoft_sub=payload->>'linkedMicrosoft' and l.google_sub=who)
      then return unavailable; end if;
    insert into public.meal_profiles as p(account,provider_url,signin_email_hash) values(who,payload->>'url',payload->>'hash')
      on conflict(account) do update set provider_url=case when payload ? 'url' then excluded.provider_url else p.provider_url end,
        signin_email_hash=coalesce(excluded.signin_email_hash,p.signin_email_hash)
      where payload ? 'url' and p.provider_url is distinct from excluded.provider_url
        or excluded.signin_email_hash is not null and p.signin_email_hash is distinct from excluded.signin_email_hash;
    return '{"ok":true}';
  elsif operation='save' then
    insert into public.meal_profiles(account) values(who) on conflict do nothing;
    update public.meal_profiles set
      bio=coalesce(payload->>'bio',bio), bio_edited=bio_edited or payload ? 'bio',
      gravatar_enabled=coalesce((payload->>'gravatarEnabled')::boolean,gravatar_enabled),
      show_bio=coalesce((payload->>'showBio')::boolean,show_bio) where account=who;
  elsif operation='reserve' then
    if payload->>'mime' not in ('image/jpeg','image/webp') then return unavailable; end if;
    insert into public.meal_profiles(account) values(who) on conflict do nothing;
    select folder into directory from public.meal_profiles where account=who;
    new_path:=directory::text||'/'||gen_random_uuid()::text||case when payload->>'mime'='image/jpeg' then '.jpg' else '.webp' end;
    insert into public.meal_avatar_files values(new_path,who,clock_timestamp()+interval '15 minutes');
    return jsonb_build_object('path',new_path);
  elsif operation='publish' or operation='remove' then
    if operation='publish' then
      update public.meal_avatar_files set expires_at=null where path=payload->>'path' and owner_account=who
        and expires_at>clock_timestamp() returning path into new_path;
      if not found then return unavailable; end if;
    end if;
    select avatar_path into old_path from public.meal_profiles where account=who;
    update public.meal_profiles set avatar_path=new_path where account=who;
    update public.meal_avatar_files set owner_account=null,expires_at=now() where path=old_path and owner_account=who;
  elsif operation<>'get' then return unavailable;
  end if;
  return jsonb_build_object('profile',public.meal_profile_projection(who,who,actor_name))
    || case when old_path is null then '{}'::jsonb else jsonb_build_object('avatarCleanup',jsonb_build_array(old_path)) end;
end $$;

-- Service-internal cleanup. Do not remove a file on an ambiguous publish
-- response: only abandoned staging paths and superseded versions are eligible.
create function public.meal_avatar_cleanup(abandon_path text default null,removed_paths text[] default '{}')
returns text[] language plpgsql security definer set search_path='' as $$
declare result text[];
begin
  perform public.dinner_social_lock();
  delete from public.meal_avatar_files where path=any(removed_paths) and owner_account is null and expires_at<=clock_timestamp();
  update public.meal_avatar_files set owner_account=null
    where path=abandon_path and owner_account is not null and expires_at is not null;
  with pending as (select path from public.meal_avatar_files where expires_at<=clock_timestamp()
    order by expires_at,path limit 50)
  update public.meal_avatar_files f set owner_account=null from pending p where f.path=p.path and f.owner_account is not null;
  select coalesce(array_agg(path),'{}') into result from (select path from public.meal_avatar_files
    where owner_account is null and (expires_at<=clock_timestamp() or path=abandon_path)
    order by (path=abandon_path) desc nulls last,expires_at,path limit 50) files;
  return result;
end $$;

create function public.meal_profile_rekey() returns trigger language plpgsql security definer set search_path='' as $$
declare alias text:='microsoft:'||new.microsoft_sub;
begin
  perform public.dinner_social_lock();
  -- Keep a chosen canonical bio (including an explicit clear). On a merge
  -- preserve the more private visibility and Gravatar settings.
  if exists(select 1 from public.meal_profiles where account=new.google_sub) then
    update public.meal_profiles g set avatar_path=coalesce(g.avatar_path,m.avatar_path),
      provider_url=coalesce(g.provider_url,m.provider_url),signin_email_hash=coalesce(g.signin_email_hash,m.signin_email_hash),
      bio=case when g.bio_edited then g.bio else m.bio end,
      bio_edited=g.bio_edited or m.bio_edited,show_bio=g.show_bio and m.show_bio,
      gravatar_enabled=g.gravatar_enabled and m.gravatar_enabled
      from public.meal_profiles m where g.account=new.google_sub and m.account=alias;
    delete from public.meal_profiles where account=alias;
  else
    update public.meal_profiles set account=new.google_sub where account=alias;
  end if;
  update public.meal_avatar_files set owner_account=new.google_sub where owner_account=alias;
  update public.meal_avatar_files set owner_account=null,expires_at=now()
    where owner_account=new.google_sub and expires_at is null
      and path is distinct from (select avatar_path from public.meal_profiles where account=new.google_sub);
  return new;
end $$;
create trigger meal_profile_rekey after insert on public.meal_microsoft_links for each row execute function public.meal_profile_rekey();

alter function public.meal_delete_account(text,boolean,text) rename to meal_delete_account_before_profiles;
create function public.meal_delete_account(actor text,microsoft boolean,session_digest text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare who text; identities text[]; result jsonb; paths text[]; folders text[];
begin
  perform public.dinner_social_lock();
  who:=public.dinner_social_actor(case when microsoft then 'microsoft:'||actor else actor end);
  identities:=array[who,(select 'microsoft:'||microsoft_sub from public.meal_microsoft_links where google_sub=who)];
  result:=public.meal_delete_account_before_profiles(actor,microsoft,session_digest);
  if result='{"ok":true}'::jsonb then
    -- Include previously superseded files in this folder when a prior Storage
    -- removal is still waiting for a retry. Linked uploads may use either folder.
    select array_agg(directory) into folders from (
      select folder::text as directory from public.meal_profiles where account=any(identities)
      union select split_part(path,'/',1) from public.meal_avatar_files where owner_account=any(identities)
    ) owned_folders;
    delete from public.meal_profiles where account=any(identities);
    with obsolete as (update public.meal_avatar_files set owner_account=null,expires_at=coalesce(expires_at,now())
      where owner_account=any(identities) or (owner_account is null and split_part(path,'/',1)=any(folders)) returning path)
    select array_agg(path) into paths from obsolete;
    if paths is not null then result:=result||jsonb_build_object('avatarCleanup',paths); end if;
  end if;
  return result;
end $$;

revoke all on function public.meal_profile_projection(text,text,text),public.meal_profile_rekey(),
  public.meal_profile_action(text,text,text,jsonb,text),public.meal_avatar_cleanup(text,text[]),
  public.meal_delete_account_before_profiles(text,boolean,text),public.meal_delete_account(text,boolean,text)
  from public,anon,authenticated;
grant execute on function public.meal_profile_action(text,text,text,jsonb,text),public.meal_avatar_cleanup(text,text[]),
  public.meal_delete_account(text,boolean,text) to service_role;
