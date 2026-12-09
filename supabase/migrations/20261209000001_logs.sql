-- Application log written by the collect Edge Function, readable by members on the Logs tab.
create table public.logs (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  level      text not null check (level in ('debug', 'info', 'warn', 'error')),
  run_id     bigint references public.runs (id) on delete cascade,
  source     text not null default '',
  message    text not null,
  details    jsonb not null default '{}'
);
create index logs_created_idx on public.logs (created_at desc);
create index logs_run_idx on public.logs (run_id);

alter table public.logs enable row level security;
create policy "members read logs" on public.logs for select to authenticated using ((select public.is_member()));
revoke all on public.logs from anon;

alter publication supabase_realtime add table public.logs;
