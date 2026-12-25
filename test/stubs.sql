do $$ begin create role anon; exception when duplicate_object then end $$;
do $$ begin create role authenticated; exception when duplicate_object then end $$;
do $$ begin create role service_role bypassrls; exception when duplicate_object then end $$;
create schema extensions; create schema auth; create schema storage;
grant usage on schema extensions, auth, storage, public to anon, authenticated, service_role;
create table auth.users(id uuid primary key default gen_random_uuid(), is_anonymous boolean default true, created_at timestamptz default now());
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint);
create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, metadata jsonb, unique(bucket_id,name));
alter table storage.objects enable row level security;
grant all on storage.objects to anon, authenticated, service_role;
create publication supabase_realtime;
create schema net; create table net.calls(url text, body jsonb);
create function net.http_post(url text, body jsonb) returns bigint language sql as $$ insert into net.calls values(url, body); select 1::bigint $$;
-- Supabase's usual permissive defaults, so the schema has to lock itself down.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
