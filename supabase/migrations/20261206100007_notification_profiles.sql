-- Keep notification snapshots and pagination unchanged. Only the owner of a
-- listed notification can receive a transient handle for its named host.
create function public.meal_notifications_list(actor text,actor_name text,payload jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare page jsonb; enriched jsonb;
begin
  page:=public.meal_social_action(actor,actor_name,'notifications-list',payload);
  if jsonb_typeof(page->'items') is distinct from 'array' then return page; end if;
  actor:=public.dinner_social_actor(actor);

  with host_handles as (
    select n.id,public.meal_profile_handle(actor,p.owner) as handle from public.dinner_notifications n
    join public.meal_plans p on p.id=n.meal_id
    where n.recipient=actor and n.kind in ('invited','cancelled') and n.snapshot ? 'hostFirstName'
      and n.snapshot->>'hostFirstName' not like '%@%'
      and p.details->>'hostRemoved' is distinct from 'true'
      and n.id in (select (item->>'id')::uuid from jsonb_array_elements(page->'items') item)
      and (p.owner=actor or exists(select 1 from public.meal_plan_members m
        where m.meal_id=p.id and public.dinner_social_actor(m.account)=actor)
        or (n.kind='invited' and public.dinner_social_open(p.details) and exists(
          select 1 from public.dinner_invitation_targets t where t.meal_id=p.id and t.state='invited'
            and public.dinner_social_actor(t.target_account)=actor and (t.expires_at is null or t.expires_at>now()))))
  )
  select coalesce(jsonb_agg(
    (case when item->'snapshot'->>'hostFirstName' like '%@%' then item #- '{snapshot,hostFirstName}' else item end)
    ||jsonb_strip_nulls(jsonb_build_object('hostProfile',h.handle)) order by ord),'[]'::jsonb)
    into enriched from jsonb_array_elements(page->'items') with ordinality published(item,ord)
    left join host_handles h on h.id=(item->>'id')::uuid;
  return jsonb_set(page,'{items}',enriched);
end $$;
revoke all on function public.meal_notifications_list(text,text,jsonb) from public,anon,authenticated;
grant execute on function public.meal_notifications_list(text,text,jsonb) to service_role;
