-- Clearing collected data refused whenever any run was marked 'running', including runs that died
-- without finishing (function time limit, redeploy). Those were only tidied up when the next run
-- started, so a stuck run could block clearing indefinitely. Now:
--   * runs marked 'running' for more than 15 minutes are marked 'interrupted' first (same rule as the
--     collect function), and
--   * a genuinely active run is refused with hint 'run_in_progress' and its start time, so the
--     dashboard can wait for it to finish and then clear.
create or replace function public.clear_collected_data(p_keep_starred boolean default true, p_clear_history boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_mentions int;
  v_runs int := 0;
  v_logs int := 0;
  v_email text;
  v_started timestamptz;
begin
  if not public.is_admin() then
    raise exception 'Only admins can clear collected data' using errcode = '42501';
  end if;

  with stuck as (
    update public.runs set status = 'interrupted', finished_at = now()
    where status = 'running' and started_at < now() - interval '15 minutes'
    returning id
  )
  insert into public.logs (level, source, message, details)
  select 'warn', 'run', 'Run marked interrupted: it never finished (time limit reached?)', jsonb_build_object('interrupted_run', id)
  from stuck;

  select started_at into v_started from public.runs where status = 'running' order by started_at limit 1;
  if v_started is not null then
    raise exception 'A collection run is in progress (started %). Wait for it to finish, then try again.',
      to_char(v_started at time zone 'utc', 'HH24:MI "UTC"')
      using hint = 'run_in_progress';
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
grant execute on function public.clear_collected_data(boolean, boolean) to authenticated;
