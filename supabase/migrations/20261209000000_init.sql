-- REstack Social Listening: schema, row-level security, RPCs and the collection schedule.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- ======================================================================== members & access
-- Everything is a shared team workspace. Only users listed in public.members can see or change data.
create table public.members (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  email      text not null,
  role       text not null default 'member' check (role in ('admin', 'member')),
  created_at timestamptz not null default now()
);

create table public.app_settings (
  id                   int primary key default 1 check (id = 1),
  interval_minutes     int  not null default 30 check (interval_minutes between 0 and 1440),
  retention_days       int  not null default 90 check (retention_days between 0 and 3650),
  webhook_url          text not null default '' check (webhook_url = '' or webhook_url ~ '^https://'),
  allowed_email_domain text not null default '',
  updated_at           timestamptz not null default now()
);
insert into public.app_settings (id) values (1);

create or replace function public.is_member()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members where user_id = auth.uid());
$$;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members where user_id = auth.uid() and role = 'admin');
$$;

-- New sign-ups: the very first account becomes admin; later accounts join automatically only when
-- their email domain matches app_settings.allowed_email_domain. Everyone else waits for an admin.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_domain text;
begin
  if not exists (select 1 from public.members) then
    insert into public.members (user_id, email, role) values (new.id, lower(new.email), 'admin');
    return new;
  end if;
  select allowed_email_domain into v_domain from public.app_settings where id = 1;
  if coalesce(v_domain, '') <> '' and lower(split_part(new.email, '@', 2)) = lower(trim(v_domain)) then
    insert into public.members (user_id, email, role) values (new.id, lower(new.email), 'member');
  end if;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.add_member(p_email text, p_role text default 'member')
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid;
begin
  if not public.is_admin() then
    raise exception 'Only admins can manage members' using errcode = '42501';
  end if;
  if p_role not in ('admin', 'member') then
    raise exception 'Role must be admin or member';
  end if;
  select id into v_uid from auth.users where lower(email) = lower(trim(p_email));
  if v_uid is null then
    raise exception 'No account uses that email yet. Ask them to sign up first.';
  end if;
  insert into public.members (user_id, email, role) values (v_uid, lower(trim(p_email)), p_role)
  on conflict (user_id) do update set role = excluded.role;
end;
$$;

create or replace function public.remove_member(p_user_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then
    raise exception 'Only admins can manage members' using errcode = '42501';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'You cannot remove yourself';
  end if;
  delete from public.members where user_id = p_user_id;
end;
$$;

revoke execute on function public.add_member(text, text), public.remove_member(uuid) from public, anon;
revoke execute on function public.handle_new_user() from public, anon, authenticated;

-- ======================================================================== monitoring config
create table public.keywords (
  id         bigint generated always as identity primary key,
  term       text not null check (char_length(trim(term)) between 2 and 200),
  exclude    text not null default '' check (char_length(exclude) <= 1000),
  enabled    boolean not null default true,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid() references auth.users (id) on delete set null
);
create unique index keywords_term_unique on public.keywords (lower(trim(term)));

create table public.sources (
  key     text primary key,
  enabled boolean not null default true
);
insert into public.sources (key) values
  ('google_news'), ('bing_news'), ('gdelt'), ('newsapi'),
  ('reddit'), ('hackernews'), ('mastodon'), ('bluesky'), ('youtube'), ('x'), ('web');

create table public.feeds (
  id         bigint generated always as identity primary key,
  name       text not null check (char_length(name) between 1 and 200),
  url        text not null unique check (url ~ '^https?://' and char_length(url) <= 2000),
  kind       text not null default 'rss' check (kind in ('rss', 'page')),
  enabled    boolean not null default true,
  created_at timestamptz not null default now()
);

-- ======================================================================== collected data
create table public.mentions (
  id              bigint generated always as identity primary key,
  keyword_id      bigint not null references public.keywords (id) on delete cascade,
  source          text not null,
  source_name     text not null default '',
  title           text not null default '',
  url             text not null,
  snippet         text not null default '',
  author          text not null default '',
  published_at    timestamptz,
  fetched_at      timestamptz not null default now(),
  ts              timestamptz generated always as (coalesce(published_at, fetched_at)) stored,
  sentiment       real not null default 0,
  sentiment_label text not null default 'neutral' check (sentiment_label in ('positive', 'neutral', 'negative')),
  starred         boolean not null default false,
  is_read         boolean not null default false,
  dedupe_key      text not null,
  unique (keyword_id, dedupe_key)
);
create index mentions_ts_idx on public.mentions (ts desc);
create index mentions_kw_ts_idx on public.mentions (keyword_id, ts desc);
create index mentions_source_idx on public.mentions (source);

create table public.runs (
  id           bigint generated always as identity primary key,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  status       text not null default 'running'
               check (status in ('running', 'ok', 'partial', 'failed', 'interrupted')),
  trigger      text not null default 'manual' check (trigger in ('manual', 'cron')),
  keyword_id   bigint references public.keywords (id) on delete set null,
  new_mentions int not null default 0,
  summary      jsonb not null default '{}'
);
-- At most one run in progress: a second insert fails, which is how the function detects "busy".
create unique index runs_one_running on public.runs (status) where status = 'running';

-- ======================================================================== row-level security
alter table public.members      enable row level security;
alter table public.app_settings enable row level security;
alter table public.keywords     enable row level security;
alter table public.sources      enable row level security;
alter table public.feeds        enable row level security;
alter table public.mentions     enable row level security;
alter table public.runs         enable row level security;

create policy "members read members"   on public.members      for select to authenticated using ((select public.is_member()));
create policy "members read settings"  on public.app_settings for select to authenticated using ((select public.is_member()));
create policy "admins update settings" on public.app_settings for update to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));

create policy "members manage keywords" on public.keywords for all to authenticated
  using ((select public.is_member())) with check ((select public.is_member()));
create policy "members read sources"    on public.sources  for select to authenticated using ((select public.is_member()));
create policy "members toggle sources"  on public.sources  for update to authenticated
  using ((select public.is_member())) with check ((select public.is_member()));
create policy "members manage feeds"    on public.feeds    for all to authenticated
  using ((select public.is_member())) with check ((select public.is_member()));

-- Mentions and runs are written by the Edge Function with the service role (which bypasses RLS).
create policy "members read mentions"   on public.mentions for select to authenticated using ((select public.is_member()));
create policy "members triage mentions" on public.mentions for update to authenticated
  using ((select public.is_member())) with check ((select public.is_member()));
create policy "members delete mentions" on public.mentions for delete to authenticated using ((select public.is_member()));
create policy "members read runs"       on public.runs     for select to authenticated using ((select public.is_member()));

-- Members may only flip triage flags on mentions, not rewrite collected content.
revoke update on public.mentions from authenticated;
grant update (starred, is_read) on public.mentions to authenticated;
revoke all on all tables in schema public from anon;

-- ======================================================================== query RPCs
-- One filter definition shared by the list, the stats and "mark all read".
-- f = {"keyword_id", "source", "sentiment", "q", "days", "starred", "unread"} (all optional)
create or replace function public.filtered_mentions(f jsonb default '{}')
returns setof public.mentions language sql stable security invoker set search_path = '' as $$
  select m.*
  from public.mentions m
  where (nullif(f->>'keyword_id', '') is null or m.keyword_id = (f->>'keyword_id')::bigint)
    and (nullif(f->>'source', '') is null or m.source = f->>'source')
    and (nullif(f->>'sentiment', '') is null or m.sentiment_label = f->>'sentiment')
    and (not coalesce((f->>'starred')::boolean, false) or m.starred)
    and (not coalesce((f->>'unread')::boolean, false) or not m.is_read)
    and (nullif(f->>'days', '') is null or m.ts >= now() - make_interval(days => (f->>'days')::int))
    and (
      coalesce(trim(f->>'q'), '') = ''
      or concat_ws(' ', m.title, m.snippet, m.author, m.source_name) ilike
         '%' || replace(replace(replace(trim(f->>'q'), '\', '\\'), '%', '\%'), '_', '\_') || '%'
    );
$$;

create or replace function public.mention_stats(f jsonb default '{}')
returns jsonb language sql stable security invoker set search_path = '' as $$
  with m as (select * from public.filtered_mentions(f))
  select jsonb_build_object(
    'total',  (select count(*) from m),
    'unread', (select count(*) from m where not is_read),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', day, 'n', n) order by day)
      from (select to_char(ts at time zone 'utc', 'YYYY-MM-DD') as day, count(*) as n from m group by 1) d), '[]'),
    'by_source', coalesce((
      select jsonb_agg(jsonb_build_object('source', source, 'n', n) order by n desc)
      from (select source, count(*) as n from m group by 1) d), '[]'),
    'by_keyword', coalesce((
      select jsonb_agg(jsonb_build_object('keyword', k.term, 'n', d.n) order by d.n desc)
      from (select keyword_id, count(*) as n from m group by 1) d join public.keywords k on k.id = d.keyword_id), '[]'),
    'by_sentiment', coalesce((
      select jsonb_agg(jsonb_build_object('label', sentiment_label, 'n', n))
      from (select sentiment_label, count(*) as n from m group by 1) d), '[]'),
    'top_outlets', coalesce((
      select jsonb_agg(jsonb_build_object('name', source_name, 'n', n) order by n desc)
      from (select source_name, count(*) as n from m where source_name <> '' group by 1 order by 2 desc limit 8) d), '[]')
  );
$$;

create or replace function public.mark_mentions_read(f jsonb default '{}')
returns int language sql volatile security invoker set search_path = '' as $$
  with u as (
    update public.mentions set is_read = true
    where not is_read and id in (select id from public.filtered_mentions(f))
    returning 1
  )
  select count(*)::int from u;
$$;

revoke execute on function public.filtered_mentions(jsonb), public.mention_stats(jsonb),
  public.mark_mentions_read(jsonb) from public, anon;

-- Live run status in the dashboard.
alter publication supabase_realtime add table public.runs;

-- ======================================================================== schedule
-- Every 5 minutes pg_cron pings the Edge Function; the function itself decides whether a run is due
-- (app_settings.interval_minutes). The project URL and shared secret are read from Vault at call time,
-- so this job does nothing until supabase/setup/vault.sql has been run (see README).
select cron.schedule(
  'soclistening-collect',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'soclistening_project_url')
           || '/functions/v1/collect',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'soclistening_cron_secret')
    ),
    body := '{"action": "run", "trigger": "cron"}'::jsonb,
    timeout_milliseconds := 5000
  )
  where exists (select 1 from vault.decrypted_secrets where name = 'soclistening_project_url');
  $$
);
