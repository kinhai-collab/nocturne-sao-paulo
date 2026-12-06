-- The same authenticated worker handles due calendar jobs and physical
-- deletion of retired avatars or abandoned uploads. Its existing schedule
-- and Vault secret are reused.
create or replace function public.meal_worker_due() returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from public.meal_calendar_jobs
      where run_after<=now() and (leased_until is null or leased_until<now()))
    or exists(select 1 from public.meal_avatar_files where expires_at<=now())
$$;
revoke all on function public.meal_worker_due() from public,anon,authenticated;

-- Upgrade only the originally shipped command. Leave custom endpoints,
-- headers, payloads, schedules, disabled jobs and other projects intact.
-- Fresh installations register the updated command in calendar-worker-schedule.sql.
do $$
declare
  job_id bigint;
  post_command constant text := $command$
  select net.http_post(
    url := 'https://mxmqqqzxopjinlkjtcnb.supabase.co/functions/v1/calendar-worker',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || secret.decrypted_secret
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  )
  from vault.decrypted_secrets secret
  where secret.name = 'enkai_calendar_worker'
    and $command$;
  legacy_command constant text := post_command || $old$exists (select 1 from public.meal_calendar_jobs
      where run_after <= now() and (leased_until is null or leased_until < now()));$old$;
begin
  if to_regclass('cron.job') is null then return; end if;
  select jobid into job_id from cron.job where jobname='enkai-calendar-sync'
    and database=current_database() and username=current_user
    and btrim(replace(command,E'\r\n',E'\n'),E' \n\r\t') =
      btrim(replace(legacy_command,E'\r\n',E'\n'),E' \n\r\t');
  if job_id is not null then
    perform cron.alter_job(job_id,command := post_command || 'public.meal_worker_due();');
  end if;
end $$;
