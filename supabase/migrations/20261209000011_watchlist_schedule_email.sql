-- Each watchlist can have its own schedule (off / every N minutes / daily at set times in a time zone)
-- and a list of email recipients. After a run of the list that finds new stories, the collect
-- function emails a digest (summary + headline + link per story) through Microsoft 365.
-- Paused lists (enabled = false) don't run on their schedule.

alter table public.watchlists
  add column schedule_mode    text not null default 'off' check (schedule_mode in ('off', 'interval', 'daily')),
  add column interval_minutes int  not null default 1440 check (interval_minutes between 5 and 1440),
  add column daily_times      text[] not null default '{08:00}'
    check (cardinality(daily_times) between 1 and 24
           and array_to_string(daily_times, ',') ~ '^([01][0-9]|2[0-3]):[0-5][0-9](,([01][0-9]|2[0-3]):[0-5][0-9])*$'),
  add column timezone         text not null default 'UTC' check (char_length(timezone) between 1 and 64),
  add column email_to         text[] not null default '{}'
    check (cardinality(email_to) <= 50
           and (cardinality(email_to) = 0
                or array_to_string(email_to, ',') ~* '^[^@,\s]+@[^@,\s]+\.[a-z]{2,}(,[^@,\s]+@[^@,\s]+\.[a-z]{2,})*$'));

-- Email outcome of each list run, shown in the run history.
alter table public.runs add column email_status text not null default '';
