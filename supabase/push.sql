-- Phone notifications. Run after schema.sql and after deploying the push function,
-- then set settings.push_url (last line) with the project ref filled in.
create extension if not exists pg_net with schema extensions;

alter table public.settings add column push_url text; -- null: notifications off
alter table public.messages add column pushed boolean not null default false;

create table public.push_keys ( -- made by the push function on first use; never leaves the server
  only_row boolean primary key default true check (only_row),
  public_key text not null, private_key text not null
);
create table public.push_subs (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms on delete cascade,
  member_id uuid not null references public.members on delete cascade,
  user_id uuid not null,
  endpoint text not null, p256dh text not null, auth text not null,
  created_at timestamptz not null default now(),
  unique (room_id, endpoint)
);
create index push_subs_member on public.push_subs (member_id);
alter table public.push_keys enable row level security;
alter table public.push_subs enable row level security;
revoke all on public.push_keys, public.push_subs from anon, authenticated;
grant select, insert on public.push_keys to service_role;

-- Only the browsers' own push services are accepted, so the server can't be pointed at anything else.
create function public.save_push(p_room uuid, p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.members := public.me_in(p_room);
begin
  if length(p_endpoint) > 1000 or p_endpoint !~
    '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)/'
    or p_p256dh !~ '^[A-Za-z0-9_-]{86,88}=?$' or p_auth !~ '^[A-Za-z0-9_-]{22}={0,2}$'
    then raise exception 'This browser''s notifications aren''t supported.'; end if;
  insert into public.push_subs (room_id, member_id, user_id, endpoint, p256dh, auth)
    values (p_room, m.id, m.user_id, p_endpoint, p_p256dh, p_auth)
  on conflict (room_id, endpoint) do update set member_id = excluded.member_id, user_id = excluded.user_id,
    p256dh = excluded.p256dh, auth = excluded.auth, created_at = now();
  delete from public.push_subs where id in (select id from public.push_subs where member_id = m.id
    order by created_at desc offset 3);
end $$;

create function public.remove_push(p_endpoint text) returns void
language sql security definer set search_path = '' as $$
  delete from public.push_subs where endpoint = p_endpoint and user_id = auth.uid()
$$;

create function public.push_new_message() returns trigger
language plpgsql security definer set search_path = '' as $$
declare u text := (select push_url from public.settings);
begin
  if u is not null and exists (select 1 from public.push_subs where room_id = new.room_id and member_id <> new.member_id) then
    perform net.http_post(url := u, body := jsonb_build_object('message', new.id));
  end if;
  return null;
exception when others then
  raise warning 'push not queued: %', sqlerrm; return null; -- never block a message over a notification
end $$;
create trigger push_new_message after insert on public.messages for each row execute function public.push_new_message();

-- Hands a message's notification out once, so repeated calls to the push function send nothing.
create function public.claim_push(p_message uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g public.messages; r public.rooms;
begin
  update public.messages set pushed = true where id = p_message and not pushed and not deleted
    and created_at > now() - interval '10 minutes' returning * into g;
  if g.id is null then return null; end if;
  select * into r from public.rooms where id = g.room_id and closed_at is null and expires_at > now();
  if r.id is null then return null; end if;
  return jsonb_build_object('title', r.name, 'code', r.code,
    'body', (select nickname from public.members where id = g.member_id) ||
      coalesce((select ' sent ' || name from public.files where id = g.file_id), ': ' || left(g.body, 200)),
    'targets', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth))
      from public.push_subs s join public.members m on m.id = s.member_id
      where s.room_id = r.id and s.member_id <> g.member_id and not m.kicked and m.left_at is null), '[]'));
end $$;

create function public.drop_push(p_ids uuid[]) returns void
language sql security definer set search_path = '' as $$ delete from public.push_subs where id = any(p_ids) $$;

revoke execute on function public.save_push(uuid,text,text,text), public.remove_push(text), public.push_new_message(),
  public.claim_push(uuid), public.drop_push(uuid[]) from public, anon, authenticated;
grant execute on function public.save_push(uuid,text,text,text), public.remove_push(text) to authenticated;
grant execute on function public.claim_push(uuid), public.drop_push(uuid[]) to service_role;

-- update public.settings set push_url = 'https://PROJECT_REF.supabase.co/functions/v1/push';
