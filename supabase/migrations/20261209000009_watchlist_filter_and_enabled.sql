-- 1. Watchlists can be paused. Scheduled runs and "run everything" collect topic keywords plus the
--    companies on at least one active watchlist; companies only on paused lists (or on no list) are
--    skipped. Running one list explicitly still collects that list.
-- 2. The dashboard can filter mentions to one watchlist (f.watchlist_id).

alter table public.watchlists add column enabled boolean not null default true;

-- Keywords a run collects. p_keyword_id: one keyword; p_watchlist_id: the companies on that list;
-- neither: topics plus companies on active lists. Only enabled keywords, always.
create or replace function public.collection_keywords(p_keyword_id bigint default null, p_watchlist_id bigint default null)
returns table (id bigint, term text, exclude text)
language sql stable security invoker set search_path = '' as $$
  select k.id, k.term, k.exclude
  from public.keywords k
  where k.enabled
    and (p_keyword_id is null or k.id = p_keyword_id)
    and case
      when p_watchlist_id is not null then exists (
        select 1 from public.watchlist_companies wc where wc.keyword_id = k.id and wc.watchlist_id = p_watchlist_id)
      when p_keyword_id is not null then true
      when k.kind = 'topic' then true
      else exists (
        select 1 from public.watchlist_companies wc join public.watchlists w on w.id = wc.watchlist_id
        where wc.keyword_id = k.id and w.enabled)
    end
  order by k.id;
$$;
revoke execute on function public.collection_keywords(bigint, bigint) from public, anon;
grant execute on function public.collection_keywords(bigint, bigint) to authenticated, service_role;

-- Same filters as before, plus watchlist_id.
create or replace function public.filtered_mentions(f jsonb default '{}')
returns setof public.mentions language sql stable security invoker set search_path = '' as $$
  select m.*
  from public.mentions m
  where (nullif(f->>'keyword_id', '') is null or m.keyword_id = (f->>'keyword_id')::bigint)
    and (nullif(f->>'watchlist_id', '') is null or exists (
          select 1 from public.watchlist_companies wc
          where wc.keyword_id = m.keyword_id and wc.watchlist_id = (f->>'watchlist_id')::bigint))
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
