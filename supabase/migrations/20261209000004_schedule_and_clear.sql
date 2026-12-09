-- Schedule modes (off / every N minutes / daily at set times), scheduler set-up from the dashboard,
-- scheduler health, and an admin action to clear collected data.

-- ======================================================================== schedule settings
alter table public.app_settings
  add column schedule_mode text not null default 'interval' check (schedule_mode in ('off', 'interval', 'daily')),
  add column daily_times   text[] not null default '{09:00}'
    check (cardinality(daily_times) between 1 and 24
           and array_to_string(daily_times, ',') ~ '^([01][0-9]|2[0-3]):[0-5][0-9](,([01][0-9]|2[0-3]):[0-5][0-9])*$'),
  add column timezone      text not null default 'UTC' check (char_length(timezone) between 1 and 64),
  add column last_cron_at  timestamptz;

-- "0 minutes" used to mean manual only.
update public.app_settings set schedule_mode = 'off', interval_minutes = 30 where interval_minutes = 0;
alter table public.app_settings drop constraint if exists app_settings_interval_minutes_check;
alter table public.app_settings add constraint app_settings_interval_minutes_check check (interval_minutes between 5 and 1440);

-- ======================================================================== scheduler secrets
-- The cron job (init migration) reads two Vault secrets. Previously both had to be created by hand
-- (supabase/setup/vault.sql) and the secret mirrored into the function's CRON_SECRET. Now the shared
-- secret is generated here, the function checks it through check_cron_secret(), and an admin supplies
-- the project URL from the dashboard with enable_scheduler().
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'soclistening_cron_secret') then
    perform vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
                                'soclistening_cron_secret', 'Shared secret for scheduled collection calls');
  end if;
end;
$$;

create or replace function public.check_cron_secret(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(p_secret, '') <> '' and exists (
    select 1 from vault.decrypted_secrets where name = 'soclistening_cron_secret' and decrypted_secret = p_secret);
$$;
revoke execute on function public.check_cron_secret(text) from public, anon, authenticated;
grant execute on function public.check_cron_secret(text) to service_role;

create or replace function public.enable_scheduler(p_project_url text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_url text := rtrim(trim(p_project_url), '/');
  v_id uuid;
begin
  if not public.is_admin() then
    raise exception 'Only admins can change the schedule' using errcode = '42501';
  end if;
  if v_url !~ '^https://[a-z0-9-]+\.supabase\.co$' then
    raise exception 'Project URL must look like https://<project-ref>.supabase.co';
  end if;
  select id into v_id from vault.secrets where name = 'soclistening_project_url';
  if v_id is null then
    perform vault.create_secret(v_url, 'soclistening_project_url', 'Project URL for scheduled collection calls');
  else
    perform vault.update_secret(v_id, v_url);
  end if;
end;
$$;
revoke execute on function public.enable_scheduler(text) from public, anon;

-- Whether the scheduler is wired up, for the Settings tab (no secret values leave the database).
create or replace function public.scheduler_status()
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when not public.is_member() then null else jsonb_build_object(
    'configured', exists (select 1 from vault.secrets where name = 'soclistening_project_url'),
    'job_active', coalesce((select active from cron.job where jobname = 'soclistening-collect'), false),
    'last_cron_at', (select last_cron_at from public.app_settings where id = 1)
  ) end;
$$;
revoke execute on function public.scheduler_status() from public, anon;

-- ======================================================================== clear collected data
create or replace function public.clear_collected_data(p_keep_starred boolean default true, p_clear_history boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_mentions int;
  v_runs int := 0;
  v_logs int := 0;
  v_email text;
begin
  if not public.is_admin() then
    raise exception 'Only admins can clear collected data' using errcode = '42501';
  end if;
  if exists (select 1 from public.runs where status = 'running') then
    raise exception 'A collection run is in progress. Wait for it to finish, then try again.';
  end if;

  delete from public.mentions where not (p_keep_starred and starred);
  get diagnostics v_mentions = row_count;

  if p_clear_history then
    delete from public.logs;
    get diagnostics v_logs = row_count;
    delete from public.runs;
    get diagnostics v_runs = row_count;
  end if;

  select email into v_email from public.members where user_id = auth.uid();
  insert into public.logs (level, source, message, details) values (
    'warn', 'admin', format('Collected data cleared by %s', coalesce(v_email, 'an admin')),
    jsonb_build_object('mentions_deleted', v_mentions, 'runs_deleted', v_runs, 'logs_deleted', v_logs,
                       'kept_starred', p_keep_starred, 'cleared_history', p_clear_history));

  return jsonb_build_object('mentions', v_mentions, 'runs', v_runs, 'logs', v_logs);
end;
$$;
revoke execute on function public.clear_collected_data(boolean, boolean) from public, anon;
