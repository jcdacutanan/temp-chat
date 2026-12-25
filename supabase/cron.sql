-- Run after deploying the cleanup function. Replace PROJECT_REF first.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.schedule('temp-rooms-cleanup', '*/10 * * * *',
  $$select net.http_post(url := 'https://PROJECT_REF.supabase.co/functions/v1/cleanup')$$);
