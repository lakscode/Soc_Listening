-- Named watchlists: members create, rename and delete lists of companies, view each list's figures,
-- and run a collection for one list. A company (keyword of kind 'company') can be on several lists;
-- removing it from a list doesn't delete it. The existing companies become the list "Real estate companies".

create table public.watchlists (
  id          bigint generated always as identity primary key,
  name        text not null check (char_length(trim(name)) between 1 and 80),
  description text not null default '' check (char_length(description) <= 300),
  created_at  timestamptz not null default now()
);
create unique index watchlists_name_unique on public.watchlists (lower(trim(name)));

create table public.watchlist_companies (
  watchlist_id bigint not null references public.watchlists (id) on delete cascade,
  keyword_id   bigint not null references public.keywords (id) on delete cascade,
  added_at     timestamptz not null default now(),
  primary key (watchlist_id, keyword_id)
);
create index watchlist_companies_keyword_idx on public.watchlist_companies (keyword_id);

alter table public.watchlists          enable row level security;
alter table public.watchlist_companies enable row level security;
create policy "members manage watchlists" on public.watchlists for all to authenticated
  using ((select public.is_member())) with check ((select public.is_member()));
create policy "members manage watchlist companies" on public.watchlist_companies for all to authenticated
  using ((select public.is_member())) with check ((select public.is_member()));
revoke all on public.watchlists, public.watchlist_companies from anon;
grant select, insert, update, delete on public.watchlists, public.watchlist_companies to authenticated, service_role;

-- Runs started for one list record it, so the run history can say which list ran.
alter table public.runs add column watchlist_id bigint references public.watchlists (id) on delete set null;

-- Starting list: every company seeded so far.
with wl as (
  insert into public.watchlists (name, description)
  values ('Real estate companies', 'Major real estate and related companies in Canada and the US')
  on conflict do nothing
  returning id
)
insert into public.watchlist_companies (watchlist_id, keyword_id)
select wl.id, k.id from wl, public.keywords k where k.kind = 'company'
on conflict do nothing;

-- ======================================================================== statistics per list
-- Replaces watchlist_stats(int): same figures, optionally limited to one list (null = all companies).
-- Also returns the ids of the lists each company is on.
drop function if exists public.watchlist_stats(int);
create function public.watchlist_stats(p_days int default 30, p_watchlist_id bigint default null)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with win as (
    select now() - make_interval(days => d) as since, now() - make_interval(days => 2 * d) as prev_since
    from (select greatest(1, least(coalesce(p_days, 30), 365)) as d) p
  ),
  co as (
    select k.* from public.keywords k
    where k.kind = 'company'
      and (p_watchlist_id is null or exists (
        select 1 from public.watchlist_companies wc where wc.keyword_id = k.id and wc.watchlist_id = p_watchlist_id))
  ),
  m as (
    select m.keyword_id, m.ts, m.sentiment_label, m.source
    from public.mentions m join co on co.id = m.keyword_id, win
    where m.ts >= win.prev_since
  ),
  cur as (
    select keyword_id, count(*) as n,
           count(*) filter (where sentiment_label = 'positive') as pos,
           count(*) filter (where sentiment_label = 'negative') as neg
    from m, win where m.ts >= win.since group by 1
  ),
  prev as (select keyword_id, count(*) as n from m, win where m.ts < win.since group by 1),
  top_source as (
    select distinct on (keyword_id) keyword_id, source
    from m, win where m.ts >= win.since
    group by keyword_id, source order by keyword_id, count(*) desc, source
  ),
  daily as (
    select keyword_id, jsonb_agg(jsonb_build_object('day', day, 'n', n) order by day) as series
    from (select keyword_id, to_char(ts at time zone 'utc', 'YYYY-MM-DD') as day, count(*) as n
          from m, win where m.ts >= win.since group by 1, 2) d
    group by 1
  ),
  last_seen as (
    select mm.keyword_id, max(mm.ts) as ts from public.mentions mm join co on co.id = mm.keyword_id group by 1
  ),
  deals as (
    select co.id as keyword_id, count(*) as n
    from co
    join public.mentions d on true
    join public.keywords dk on dk.id = d.keyword_id and dk.kind = 'topic'
    cross join win
    where d.ts >= win.since
      and position(lower(co.term) in lower(d.title || ' ' || d.snippet)) > 0
    group by co.id
  ),
  lists as (
    select wc.keyword_id, jsonb_agg(wc.watchlist_id order by wc.watchlist_id) as ids
    from public.watchlist_companies wc join co on co.id = wc.keyword_id group by 1
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', co.id, 'term', co.term, 'category', co.category, 'ticker', co.ticker, 'region', co.region,
      'website', co.website, 'enabled', co.enabled, 'exclude', co.exclude,
      'mentions', coalesce(cur.n, 0), 'previous', coalesce(prev.n, 0),
      'positive', coalesce(cur.pos, 0), 'negative', coalesce(cur.neg, 0),
      'deal_mentions', coalesce(deals.n, 0), 'top_source', top_source.source,
      'last_mention_at', last_seen.ts, 'daily', coalesce(daily.series, '[]'::jsonb),
      'lists', coalesce(lists.ids, '[]'::jsonb)
    ) order by coalesce(cur.n, 0) desc, co.term), '[]'::jsonb)
  from co
  left join cur on cur.keyword_id = co.id
  left join prev on prev.keyword_id = co.id
  left join top_source on top_source.keyword_id = co.id
  left join daily on daily.keyword_id = co.id
  left join last_seen on last_seen.keyword_id = co.id
  left join deals on deals.keyword_id = co.id
  left join lists on lists.keyword_id = co.id;
$$;
revoke execute on function public.watchlist_stats(int, bigint) from public, anon;
grant execute on function public.watchlist_stats(int, bigint) to authenticated;
