-- Companies are collected only together with the topic keywords: a result is kept when it names the
-- company AND contains one of the active keywords on the Keywords tab. Topic keywords are no longer
-- searched on their own.
--   * mentions.matched: the keywords a mention contains.
--   * collection_keywords() returns companies only.
--   * watchlist_stats() reports each company's top matched keywords instead of "deal news".

alter table public.mentions add column matched text[] not null default '{}';

create or replace function public.collection_keywords(p_keyword_id bigint default null, p_watchlist_id bigint default null)
returns table (id bigint, term text, exclude text)
language sql stable security invoker set search_path = '' as $$
  select k.id, k.term, k.exclude
  from public.keywords k
  where k.enabled
    and k.kind = 'company'
    and (p_keyword_id is null or k.id = p_keyword_id)
    and case
      when p_watchlist_id is not null then exists (
        select 1 from public.watchlist_companies wc where wc.keyword_id = k.id and wc.watchlist_id = p_watchlist_id)
      when p_keyword_id is not null then true
      else exists (
        select 1 from public.watchlist_companies wc join public.watchlists w on w.id = wc.watchlist_id
        where wc.keyword_id = k.id and w.enabled)
    end
  order by k.id;
$$;

create or replace function public.watchlist_stats(p_days int default 30, p_watchlist_id bigint default null)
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
    select m.keyword_id, m.ts, m.sentiment_label, m.source, m.matched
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
  kw as (
    -- Which keywords this company's mentions matched, most frequent first (top 3).
    select keyword_id, jsonb_agg(jsonb_build_object('term', term, 'n', n) order by n desc, term) filter (where rk <= 3) as top
    from (
      select keyword_id, term, count(*) as n, row_number() over (partition by keyword_id order by count(*) desc, term) as rk
      from m, win, unnest(m.matched) as term
      where m.ts >= win.since
      group by keyword_id, term
    ) t
    group by keyword_id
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
      'keywords', coalesce(kw.top, '[]'::jsonb), 'top_source', top_source.source,
      'last_mention_at', last_seen.ts, 'daily', coalesce(daily.series, '[]'::jsonb),
      'lists', coalesce(lists.ids, '[]'::jsonb)
    ) order by coalesce(cur.n, 0) desc, co.term), '[]'::jsonb)
  from co
  left join cur on cur.keyword_id = co.id
  left join prev on prev.keyword_id = co.id
  left join top_source on top_source.keyword_id = co.id
  left join daily on daily.keyword_id = co.id
  left join last_seen on last_seen.keyword_id = co.id
  left join kw on kw.keyword_id = co.id
  left join lists on lists.keyword_id = co.id;
$$;
revoke execute on function public.watchlist_stats(int, bigint) from public, anon;
grant execute on function public.watchlist_stats(int, bigint) to authenticated;
