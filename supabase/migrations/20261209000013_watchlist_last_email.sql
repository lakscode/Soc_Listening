-- When each watchlist last emailed its recipients (scheduled digest or "Send email now"), so a manual
-- send can cover "everything since the last email".
alter table public.watchlists add column last_email_at timestamptz;
