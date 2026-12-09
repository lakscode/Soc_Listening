-- Default keyword set: acquisitions, mergers and startup / company funding news.
-- Exclusions drop the common non-deal uses of a term. Existing keywords are left untouched
-- (case-insensitive match), so this is safe to run on a project that already has some of them.
insert into public.keywords (term, exclude) values
  -- Acquisitions & mergers
  ('acquisition',      'customer acquisition, user acquisition, talent acquisition, data acquisition, land acquisition, acquisition cost, image acquisition'),
  ('acquires',         ''),
  ('to acquire',       'customer, customers, users, skills, talent, land'),
  ('merger',           ''),
  ('takeover',         'halftime, playlist, Instagram takeover, TikTok takeover, social media takeover, kitchen takeover'),
  ('buyout',           ''),
  ('private equity',   ''),
  -- Startup & company funding
  ('startup funding',  ''),
  ('funding round',    ''),
  ('seed round',       ''),
  ('Series A',         ''),
  ('Series B',         ''),
  ('venture capital',  ''),
  ('IPO',              '')
on conflict do nothing;
