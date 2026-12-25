-- Run after deploying the cleanup function. Replace PROJECT_REF first.
-- Looks every minute, and only calls the function when there is something to delete.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.schedule('temp-chat-cleanup', '* * * * *',
  $$select net.http_post(url := 'https://PROJECT_REF.supabase.co/functions/v1/cleanup')
    where exists (select 1 from public.rooms where closed_at is not null or expires_at <= now())
      or exists (select 1 from public.files where status = 'deleted') or exists (select 1 from public.purge_list())$$);
select cron.schedule('temp-chat-cron-log', '17 3 * * *',
  $$delete from cron.job_run_details where start_time < now() - interval '2 days'$$);
