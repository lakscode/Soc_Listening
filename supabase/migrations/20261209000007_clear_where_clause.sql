-- Supabase blocks DELETE without a WHERE clause (pg_safeupdate, error 21000 "DELETE requires a WHERE
-- clause"), which broke "also clear run history and logs" in clear_collected_data. Same function as
-- 20261209000006, with explicit WHERE clauses on the two full-table deletes.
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
    delete from public.logs where id is not null;
    get diagnostics v_logs = row_count;
    delete from public.runs where id is not null;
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
