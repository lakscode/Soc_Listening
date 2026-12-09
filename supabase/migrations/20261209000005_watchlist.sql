-- Company watchlist: companies are keywords of kind 'company' with a category, ticker and region.
-- Also: per (keyword, channel) check times so runs rotate through more searches than fit in one run.

alter table public.keywords
  add column kind     text not null default 'topic' check (kind in ('topic', 'company')),
  add column category text not null default '' check (char_length(category) <= 60),
  add column ticker   text not null default '' check (char_length(ticker) <= 20),
  add column region   text not null default '' check (char_length(region) <= 60),
  add column website  text not null default '' check (website = '' or website ~ '^https?://');
create index keywords_kind_idx on public.keywords (kind);

-- ======================================================================== search rotation
create table public.checks (
  keyword_id      bigint not null references public.keywords (id) on delete cascade,
  source          text not null,
  last_checked_at timestamptz not null,
  primary key (keyword_id, source)
);
alter table public.checks enable row level security;
create policy "members read checks" on public.checks for select to authenticated using ((select public.is_member()));
revoke all on public.checks from anon;
grant select on public.checks to authenticated;
grant select, insert, update, delete on public.checks to service_role;

-- ======================================================================== seed watchlist
-- A starting set of major real estate and related companies (Canada and the US). Edit freely on the
-- Watchlist tab. Names that also have everyday meanings carry exclusions. Tickers are primary listings
-- (TSX units end in .UN); private companies have none.
insert into public.keywords (term, kind, category, ticker, region, exclude) values
  -- Portals & proptech
  ('Zillow',            'company', 'Portals & proptech', 'Z',    'US', ''),
  ('Redfin',            'company', 'Portals & proptech', '',     'US', ''),
  ('Realtor.com',       'company', 'Portals & proptech', '',     'US', ''),
  ('Opendoor',          'company', 'Portals & proptech', 'OPEN', 'US', ''),
  ('Offerpad',          'company', 'Portals & proptech', 'OPAD', 'US', ''),
  ('CoStar',            'company', 'Portals & proptech', 'CSGP', 'US', ''),
  ('AppFolio',          'company', 'Portals & proptech', 'APPF', 'US', ''),
  ('Yardi',             'company', 'Portals & proptech', '',     'US', ''),
  ('RealPage',          'company', 'Portals & proptech', '',     'US', ''),
  ('Entrata',           'company', 'Portals & proptech', '',     'US', ''),
  ('MRI Software',      'company', 'Portals & proptech', '',     'US', ''),
  ('Procore',           'company', 'Portals & proptech', 'PCOR', 'US', ''),
  ('Matterport',        'company', 'Portals & proptech', '',     'US', ''),
  ('Roofstock',         'company', 'Portals & proptech', '',     'US', ''),
  ('Pacaso',            'company', 'Portals & proptech', '',     'US', ''),
  ('Bilt Rewards',      'company', 'Portals & proptech', '',     'US', ''),
  ('Juniper Square',    'company', 'Portals & proptech', '',     'US', ''),
  ('Fundrise',          'company', 'Portals & proptech', '',     'US', ''),
  -- Brokerages
  ('Compass',           'company', 'Brokerage', 'COMP', 'US',
     'moral compass, Compass Group, Compass Pathways, Compass Minerals, Compass Diversified, digital compass, magnetic compass'),
  ('eXp Realty',        'company', 'Brokerage', 'EXPI', 'US', ''),
  ('Keller Williams',   'company', 'Brokerage', '',     'US', ''),
  ('RE/MAX',            'company', 'Brokerage', 'RMAX', 'US', ''),
  ('Coldwell Banker',   'company', 'Brokerage', '',     'US', ''),
  ('Century 21',        'company', 'Brokerage', '',     'US', 'department store, Century 21 Stores'),
  ('Sotheby''s International Realty', 'company', 'Brokerage', '', 'US', ''),
  ('Douglas Elliman',   'company', 'Brokerage', 'DOUG', 'US', ''),
  ('Anywhere Real Estate', 'company', 'Brokerage', '',  'US', ''),
  ('Berkshire Hathaway HomeServices', 'company', 'Brokerage', '', 'US', ''),
  ('Royal LePage',      'company', 'Brokerage', '',     'Canada', ''),
  -- Commercial real estate services
  ('CBRE',              'company', 'Commercial real estate services', 'CBRE', 'US', ''),
  ('JLL',               'company', 'Commercial real estate services', 'JLL',  'US', ''),
  ('Cushman & Wakefield', 'company', 'Commercial real estate services', 'CWK', 'US', ''),
  ('Colliers',          'company', 'Commercial real estate services', 'CIGI', 'Canada', ''),
  ('Newmark',           'company', 'Commercial real estate services', 'NMRK', 'US', ''),
  ('Marcus & Millichap', 'company', 'Commercial real estate services', 'MMI', 'US', ''),
  ('FirstService',      'company', 'Commercial real estate services', 'FSV',  'Canada', ''),
  ('Altus Group',       'company', 'Commercial real estate services', 'AIF',  'Canada', ''),
  -- REITs (US)
  ('Prologis',          'company', 'REIT', 'PLD',  'US', ''),
  ('Simon Property Group', 'company', 'REIT', 'SPG', 'US', ''),
  ('Public Storage',    'company', 'REIT', 'PSA',  'US', ''),
  ('Realty Income',     'company', 'REIT', 'O',    'US', ''),
  ('Welltower',         'company', 'REIT', 'WELL', 'US', ''),
  ('AvalonBay',         'company', 'REIT', 'AVB',  'US', ''),
  ('Equity Residential', 'company', 'REIT', 'EQR', 'US', ''),
  ('Invitation Homes',  'company', 'REIT', 'INVH', 'US', ''),
  ('Vornado',           'company', 'REIT', 'VNO',  'US', ''),
  ('Kimco Realty',      'company', 'REIT', 'KIM',  'US', ''),
  ('Ventas',            'company', 'REIT', 'VTR',  'US', ''),
  -- REITs (Canada)
  ('RioCan',            'company', 'REIT', 'REI.UN', 'Canada', ''),
  ('CAPREIT',           'company', 'REIT', 'CAR.UN', 'Canada', ''),
  ('Allied Properties', 'company', 'REIT', 'AP.UN',  'Canada', ''),
  ('Choice Properties', 'company', 'REIT', 'CHP.UN', 'Canada', ''),
  ('SmartCentres',      'company', 'REIT', 'SRU.UN', 'Canada', ''),
  ('Boardwalk REIT',    'company', 'REIT', 'BEI.UN', 'Canada', ''),
  ('H&R REIT',          'company', 'REIT', 'HR.UN',  'Canada', ''),
  ('Granite REIT',      'company', 'REIT', 'GRT.UN', 'Canada', ''),
  -- Investors & operators
  ('Blackstone',        'company', 'Investors & operators', 'BX', 'US', ''),
  ('Brookfield Properties', 'company', 'Investors & operators', '', 'Canada', ''),
  ('Starwood Capital',  'company', 'Investors & operators', '', 'US', ''),
  ('Greystar',          'company', 'Investors & operators', '', 'US', ''),
  ('Tricon Residential', 'company', 'Investors & operators', '', 'Canada', ''),
  -- Homebuilders & developers
  ('D.R. Horton',       'company', 'Homebuilders & developers', 'DHI', 'US', ''),
  ('Lennar',            'company', 'Homebuilders & developers', 'LEN', 'US', ''),
  ('PulteGroup',        'company', 'Homebuilders & developers', 'PHM', 'US', ''),
  ('Toll Brothers',     'company', 'Homebuilders & developers', 'TOL', 'US', ''),
  ('KB Home',           'company', 'Homebuilders & developers', 'KBH', 'US', ''),
  ('Minto Group',       'company', 'Homebuilders & developers', '', 'Canada', ''),
  ('Concord Pacific',   'company', 'Homebuilders & developers', '', 'Canada', ''),
  ('Bosa Properties',   'company', 'Homebuilders & developers', '', 'Canada', ''),
  ('Polygon Homes',     'company', 'Homebuilders & developers', '', 'Canada', ''),
  ('Anthem Properties', 'company', 'Homebuilders & developers', '', 'Canada', ''),
  -- Mortgage & title
  ('Rocket Mortgage',   'company', 'Mortgage & title', 'RKT',  'US', ''),
  ('United Wholesale Mortgage', 'company', 'Mortgage & title', 'UWMC', 'US', ''),
  ('Fannie Mae',        'company', 'Mortgage & title', '',     'US', ''),
  ('Freddie Mac',       'company', 'Mortgage & title', '',     'US', ''),
  ('First American Financial', 'company', 'Mortgage & title', 'FAF', 'US', ''),
  ('Fidelity National Financial', 'company', 'Mortgage & title', 'FNF', 'US', '')
on conflict do nothing;

-- ======================================================================== watchlist statistics
-- Per company over the last p_days (and the p_days before, for the trend): counts, sentiment, last
-- mention, busiest channel, a daily series, and "deal news": mentions collected for topic keywords
-- (acquisitions, funding…) whose title or snippet names the company.
create or replace function public.watchlist_stats(p_days int default 30)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with win as (
    select now() - make_interval(days => d) as since, now() - make_interval(days => 2 * d) as prev_since
    from (select greatest(1, least(coalesce(p_days, 30), 365)) as d) p
  ),
  co as (select * from public.keywords where kind = 'company'),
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
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', co.id, 'term', co.term, 'category', co.category, 'ticker', co.ticker, 'region', co.region,
      'website', co.website, 'enabled', co.enabled, 'exclude', co.exclude,
      'mentions', coalesce(cur.n, 0), 'previous', coalesce(prev.n, 0),
      'positive', coalesce(cur.pos, 0), 'negative', coalesce(cur.neg, 0),
      'deal_mentions', coalesce(deals.n, 0), 'top_source', top_source.source,
      'last_mention_at', last_seen.ts, 'daily', coalesce(daily.series, '[]'::jsonb)
    ) order by coalesce(cur.n, 0) desc, co.term), '[]'::jsonb)
  from co
  left join cur on cur.keyword_id = co.id
  left join prev on prev.keyword_id = co.id
  left join top_source on top_source.keyword_id = co.id
  left join daily on daily.keyword_id = co.id
  left join last_seen on last_seen.keyword_id = co.id
  left join deals on deals.keyword_id = co.id;
$$;
revoke execute on function public.watchlist_stats(int) from public, anon;
grant execute on function public.watchlist_stats(int) to authenticated;
