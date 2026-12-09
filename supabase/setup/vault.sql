-- Run once in the Supabase SQL editor after deploying, to switch on scheduled collection.
-- Replace both placeholders. Use the SAME secret you set with:
--   supabase secrets set CRON_SECRET=<the-same-random-string>
-- Generate one with: openssl rand -hex 32   (or any long random string)

select vault.create_secret('https://<your-project-ref>.supabase.co', 'soclistening_project_url');
select vault.create_secret('<the-same-random-string>', 'soclistening_cron_secret');

-- To change a value later:
--   select vault.update_secret((select id from vault.secrets where name = 'soclistening_cron_secret'), '<new>');
-- To check the schedule:
--   select * from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'soclistening-collect')
--   order by start_time desc limit 10;
