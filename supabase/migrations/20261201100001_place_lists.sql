-- Private account lists. Nothing here grants dinner or social access.
create table public.meal_place_lists (
  id uuid primary key default gen_random_uuid(), owner_account text not null,
  name text not null check(length(name)<=60 and length(btrim(name))>0),
  version integer not null default 1 check(version>=1),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index meal_place_lists_owner on public.meal_place_lists(owner_account);
create table public.meal_place_list_items (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.meal_place_lists on delete cascade,
  name text not null check(length(name)<=120 and length(btrim(name))>0),
  location text not null default '' check(length(location)<=120),
  place_id text check(length(place_id)<=255),
  note text not null default '' check(length(note)<=200), position integer not null check(position>=0),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index meal_place_list_items_list on public.meal_place_list_items(list_id,position);
-- Receipts survive list edits/deletions, so a retry after a lost response cannot
-- resurrect places or append a note a second time. No device identity is stored.
create table public.meal_place_list_imports (
  owner_account text not null, import_id uuid not null, moved integer not null,
  created_at timestamptz not null default now(), primary key(owner_account,import_id)
);

create function public.meal_place_lists_get(who text) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('account',public.dinner_social_actor(who),'lists',coalesce((
    select jsonb_agg(jsonb_build_object('id',l.id,'name',l.name,'version',l.version,'places',coalesce((
      select jsonb_agg(jsonb_build_object('id',i.id,'name',i.name,'location',i.location,'placeId',i.place_id,
        'note',i.note,'position',i.position,'createdAt',i.created_at,'updatedAt',i.updated_at) order by i.position,i.created_at,i.id)
      from public.meal_place_list_items i where i.list_id=l.id),'[]'::jsonb)) order by l.created_at,l.id)
    from public.meal_place_lists l where l.owner_account=public.dinner_social_actor(who)),'[]'::jsonb))
$$;

-- A single lock also orders these writes against account linking.
alter function public.meal_social_action(text,text,text,jsonb) rename to meal_social_before_place_lists;
create function public.meal_social_action(actor text, actor_name text, operation text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare l public.meal_place_lists; item public.meal_place_list_items; src public.meal_place_lists;
  row_data jsonb; place jsonb; expected jsonb; ident uuid; moved integer:=0; receipt integer;
  list_name text; place_name text; loc text; memo text; merged text; pos integer; checked uuid[]:='{}';
  unavailable constant jsonb:='{"error":"unavailable"}';
begin
  if operation not in ('lists-get','list-create','list-rename','list-delete','list-save','list-remove','lists-import') then
    return public.meal_social_before_place_lists(actor,actor_name,operation,payload);
  end if;
  perform public.dinner_social_lock();
  actor:=public.dinner_social_actor(actor);
  if actor is null or btrim(actor)='' or jsonb_typeof(payload) is distinct from 'object' then return unavailable; end if;
  if operation='lists-get' then return public.meal_place_lists_get(actor); end if;
  if operation='list-create' then
    if jsonb_typeof(payload->'name') is distinct from 'string' or length(payload->>'name')>60
      or btrim(payload->>'name')='' then return unavailable; end if;
    if (select count(*) from public.meal_place_lists where owner_account=actor)>=20 then return '{"error":"list_limit"}'; end if;
    insert into public.meal_place_lists(owner_account,name) values(actor,btrim(payload->>'name')) returning * into l;
  elsif operation='lists-import' then
    ident:=(payload->>'importId')::uuid;
    if ident is null then return unavailable; end if;
    select i.moved into receipt from public.meal_place_list_imports i where i.owner_account=actor and i.import_id=ident;
    if found then return public.meal_place_lists_get(actor)||jsonb_build_object('moved',receipt); end if;
    if jsonb_typeof(payload->'lists') is distinct from 'array' or jsonb_array_length(payload->'lists')>20
      or jsonb_typeof(payload->'versions') is distinct from 'array' then return unavailable; end if;
    -- Errors inside this subtransaction roll back the entire import, including
    -- lists already processed. The device copy is safe to retry or edit.
    begin
      for row_data in select value from jsonb_array_elements(payload->'lists') loop
        list_name:=btrim(row_data->>'name');
        if jsonb_typeof(row_data->'name') is distinct from 'string' or coalesce(list_name,'')=''
          or length(row_data->>'name')>60 or jsonb_typeof(row_data->'places') is distinct from 'array'
          or jsonb_array_length(row_data->'places')>200 then raise check_violation; end if;
        select * into l from public.meal_place_lists where owner_account=actor and lower(name)=lower(list_name) order by created_at,id limit 1;
        if found then
          -- Only require the original version once when device list names repeat.
          if not(l.id=any(checked)) then
            select value into expected from jsonb_array_elements(payload->'versions') where value->>'id'=l.id::text;
            if expected is null or (expected->>'version')::integer is distinct from l.version then raise sqlstate 'P0002'; end if;
          end if;
        else
          if (select count(*) from public.meal_place_lists where owner_account=actor)>=20 then raise sqlstate 'P0003'; end if;
          insert into public.meal_place_lists(owner_account,name) values(actor,list_name) returning * into l;
        end if;
        checked:=array_append(checked,l.id);
        for place in select value from jsonb_array_elements(row_data->'places') loop
          place_name:=btrim(place->>'name'); loc:=coalesce(place->>'location',''); memo:=coalesce(place->>'note','');
          if jsonb_typeof(place->'name') is distinct from 'string' or coalesce(place_name,'')='' or length(place->>'name')>120
            or length(loc)>120 or length(memo)>200 or length(place->>'placeId')>255 then raise check_violation; end if;
          select * into item from public.meal_place_list_items where list_id=l.id and lower(name)=lower(place_name)
            and lower(location)=lower(loc) order by position,id limit 1;
          if found then
            merged:=case when memo='' or strpos(E'\n'||item.note||E'\n',E'\n'||memo||E'\n')>0 then item.note when item.note='' then memo else item.note||E'\n'||memo end;
            if length(merged)>200 then raise check_violation; end if;
            update public.meal_place_list_items set note=merged,updated_at=now() where id=item.id;
          else
            if (select count(*) from public.meal_place_list_items where list_id=l.id)>=200 then raise sqlstate 'P0003'; end if;
            select coalesce(max(position)+1,0) into pos from public.meal_place_list_items where list_id=l.id;
            insert into public.meal_place_list_items(list_id,name,location,place_id,note,position)
              values(l.id,place_name,loc,place->>'placeId',memo,pos);
          end if;
          moved:=moved+1;
        end loop;
        -- Bump once after the whole import so duplicate device names share the
        -- same expected version. The final update below covers touched lists.
      end loop;
      update public.meal_place_lists set version=version+1,updated_at=now() where owner_account=actor and id=any(checked);
      insert into public.meal_place_list_imports(owner_account,import_id,moved) values(actor,ident,moved);
    exception when no_data_found then return '{"error":"stale"}';
      when too_many_rows then return '{"error":"list_limit"}';
      when check_violation or not_null_violation then return '{"error":"import_limit"}';
    end;
    return public.meal_place_lists_get(actor)||jsonb_build_object('moved',moved);
  else
    select * into l from public.meal_place_lists where id=(payload->>'id')::uuid and owner_account=actor for update;
    if not found then return unavailable; end if;
    -- Resolve every list's ownership before reporting a version conflict.
    if operation='list-save' and payload ? 'sourceId' then
      select * into src from public.meal_place_lists where id=(payload->>'sourceId')::uuid and owner_account=actor for update;
      if not found or src.id=l.id then return unavailable; end if;
    end if;
    if l.version is distinct from (payload->>'version')::integer then return '{"error":"stale"}'; end if;
    if operation='list-delete' then delete from public.meal_place_lists where id=l.id;
    elsif operation='list-rename' then
      if jsonb_typeof(payload->'name') is distinct from 'string' or length(payload->>'name')>60 or btrim(payload->>'name')='' then return unavailable; end if;
      update public.meal_place_lists set name=btrim(payload->>'name') where id=l.id;
    elsif operation='list-remove' then
      delete from public.meal_place_list_items where list_id=l.id and id=(payload->>'itemId')::uuid;
      if not found then return unavailable; end if;
    else
      place:=payload->'place'; place_name:=btrim(place->>'name'); loc:=coalesce(place->>'location',''); memo:=coalesce(place->>'note','');
      if jsonb_typeof(place->'name') is distinct from 'string' or coalesce(place_name,'')='' or length(place->>'name')>120
        or length(loc)>120 or length(memo)>200 or length(place->>'placeId')>255 then return unavailable; end if;
      if payload ? 'itemId' then
        select * into item from public.meal_place_list_items where list_id=l.id and id=(payload->>'itemId')::uuid;
        if not found then return unavailable; end if;
      else
        select * into item from public.meal_place_list_items where list_id=l.id and
          ((place->>'placeId' is not null and place_id=place->>'placeId') or (lower(name)=lower(place_name) and lower(location)=lower(loc)))
          order by position,id limit 1;
      end if;
      -- Moving between lists is atomic and checks both versions.
      if payload ? 'sourceId' then
        if src.version is distinct from (payload->>'sourceVersion')::integer then return '{"error":"stale"}'; end if;
        if not exists(select 1 from public.meal_place_list_items where list_id=src.id and id=(payload->>'sourceItemId')::uuid) then return unavailable; end if;
      end if;
      if item.id is null then
        if (select count(*) from public.meal_place_list_items where list_id=l.id)>=200 then return '{"error":"place_limit"}'; end if;
        select coalesce(max(position)+1,0) into pos from public.meal_place_list_items where list_id=l.id;
        insert into public.meal_place_list_items(list_id,name,location,place_id,note,position)
          values(l.id,place_name,loc,place->>'placeId',memo,pos);
      else
        update public.meal_place_list_items set name=place_name,location=loc,place_id=place->>'placeId',note=memo,updated_at=now() where id=item.id;
      end if;
      if src.id is not null then
        delete from public.meal_place_list_items where list_id=src.id and id=(payload->>'sourceItemId')::uuid;
        update public.meal_place_lists set version=version+1,updated_at=now() where id=src.id;
      end if;
    end if;
    if operation<>'list-delete' then update public.meal_place_lists set version=version+1,updated_at=now() where id=l.id; end if;
  end if;
  return public.meal_place_lists_get(actor)||jsonb_build_object('id',l.id);
exception when invalid_text_representation or numeric_value_out_of_range or check_violation or not_null_violation then return unavailable;
end $$;

-- Preserve every pre-link list and receipt, even above the new-list cap.
create function public.meal_place_lists_rekey() returns trigger
language plpgsql security definer set search_path='' as $$
declare old_account text:='microsoft:'||new.microsoft_sub;
begin
  perform public.dinner_social_lock();
  update public.meal_place_lists set owner_account=new.google_sub,version=version+1,updated_at=now() where owner_account=old_account;
  insert into public.meal_place_list_imports(owner_account,import_id,moved,created_at)
    select new.google_sub,import_id,moved,created_at from public.meal_place_list_imports where owner_account=old_account on conflict do nothing;
  delete from public.meal_place_list_imports where owner_account=old_account;
  return new;
end $$;
create trigger meal_place_lists_rekey after insert on public.meal_microsoft_links for each row execute function public.meal_place_lists_rekey();

do $$
declare n text; f regprocedure;
begin
  foreach n in array array['meal_place_lists','meal_place_list_items','meal_place_list_imports'] loop
    execute format('alter table public.%I enable row level security',n);
    execute format('revoke all on public.%I from public,anon,authenticated',n);
    execute format('grant all on public.%I to service_role',n);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname in('meal_social_before_place_lists','meal_social_action','meal_place_lists_get','meal_place_lists_rekey') loop
    execute format('revoke all on function %s from public,anon,authenticated',f);
    execute format('grant execute on function %s to service_role',f);
  end loop;
end $$;
