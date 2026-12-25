-- Temp Chat: run once in a new Supabase project (SQL editor or Management API).
-- Then run push.sql for phone notifications.
-- Clients touch no table directly except a narrow, RLS-guarded read of rooms (for
-- realtime pokes). Everything else goes through the functions below.
create extension if not exists pgcrypto with schema extensions;

create table public.settings (
  only_row boolean primary key default true check (only_row),
  open_rooms int not null default 3,              -- open at once, across the whole site
  room_bytes bigint not null default 314572800,   -- 300 MB per room
  file_bytes bigint not null default 26214400,    -- 25 MB per file
  total_bytes bigint not null default 996147200,  -- 950 MB overall (free tier is 1 GB)
  room_life interval not null default '24 hours', -- the longest a room can last
  room_idle interval not null default '5 minutes', -- closes sooner after this long without activity
  rooms_per_person int not null default 1,
  people_per_room int not null default 100,
  messages_per_room int not null default 3000
);
insert into public.settings default values;

create table public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  name text not null check (char_length(name) between 1 and 60),
  owner uuid not null,
  created_at timestamptz not null default now(),
  ends_at timestamptz not null,     -- hard end
  expires_at timestamptz not null,  -- moves forward with activity, never past ends_at
  closed_at timestamptz,
  rev bigint not null default 0
);
create table public.room_secrets (
  room_id uuid primary key references public.rooms on delete cascade,
  pass_hash text,
  fails int not null default 0,
  fails_since timestamptz not null default now()
);
create table public.members (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms on delete cascade,
  user_id uuid not null,
  nickname text not null check (char_length(nickname) between 1 and 30),
  kicked boolean not null default false,
  left_at timestamptz,
  joined_at timestamptz not null default now(),
  unique (room_id, user_id)
);
create unique index members_nick on public.members (room_id, lower(nickname)) where not kicked and left_at is null;
create table public.files (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms,
  member_id uuid not null,
  user_id uuid not null,
  name text not null check (char_length(name) between 1 and 200),
  mime text not null default 'application/octet-stream',
  size bigint not null check (size > 0),
  status text not null default 'pending' check (status in ('pending','ready','deleted')),
  created_at timestamptz not null default now()
);
create index files_room on public.files (room_id);
create table public.messages (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  room_id uuid not null references public.rooms on delete cascade,
  member_id uuid not null references public.members on delete cascade,
  body text not null default '' check (char_length(body) <= 4000),
  file_id uuid references public.files on delete set null,
  deleted boolean not null default false,
  rev bigint not null,
  created_at timestamptz not null default now()
);
create index messages_rev on public.messages (room_id, rev);
-- Reports outlive the room, so they keep their own copy of the text.
create table public.reports (
  id bigint generated always as identity primary key,
  room_id uuid not null, room_name text, reporter uuid not null,
  message_id uuid not null, author uuid, nickname text, body text, file_name text, reason text,
  created_at timestamptz not null default now(),
  unique (message_id, reporter)
);

alter table public.settings enable row level security;
alter table public.rooms enable row level security;
alter table public.room_secrets enable row level security;
alter table public.members enable row level security;
alter table public.files enable row level security;
alter table public.messages enable row level security;
alter table public.reports enable row level security;
revoke all on public.settings, public.rooms, public.room_secrets, public.members,
  public.files, public.messages, public.reports from anon, authenticated;

-- ---------- helpers ----------
create function public.is_member(r uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members
    where room_id = r and user_id = (select auth.uid()) and not kicked and left_at is null)
$$;

create function public.can_upload(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.files f join public.rooms r on r.id = f.room_id
    where f.room_id::text || '/' || f.id::text = path
      and f.user_id = (select auth.uid()) and f.status = 'pending'
      and f.created_at > now() - interval '1 hour'
      and r.closed_at is null and r.expires_at > now() and public.is_member(r.id))
$$;

create function public.can_read_file(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.files f join public.rooms r on r.id = f.room_id
    where f.room_id::text || '/' || f.id::text = path
      and (f.status = 'ready' or (f.status = 'pending' and f.user_id = (select auth.uid())))
      and r.closed_at is null and r.expires_at > now() and public.is_member(r.id))
$$;

-- Counts the larger of the declared and the really stored size, so lying about size gains nothing.
create function public.room_used(r uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(greatest(f.size, coalesce((o.metadata->>'size')::bigint, 0))), 0)::bigint
  from public.files f
  left join storage.objects o on o.bucket_id = 'rooms' and o.name = f.room_id::text || '/' || f.id::text
  where f.room_id = r and f.status <> 'deleted'
$$;

create function public.total_used() returns bigint
language sql stable security definer set search_path = '' as $$
  select (coalesce((select sum((metadata->>'size')::bigint) from storage.objects where bucket_id = 'rooms'), 0)
    + coalesce((select sum(f.size) from public.files f where f.status = 'pending' and not exists
        (select 1 from storage.objects o where o.bucket_id = 'rooms'
          and o.name = f.room_id::text || '/' || f.id::text)), 0))::bigint
$$;

-- Caller's active membership; raises if the room is over or they are not in it.
create function public.me_in(r uuid) returns public.members
language plpgsql stable security definer set search_path = '' as $$
declare m public.members;
begin
  select mm.* into m from public.members mm join public.rooms rr on rr.id = mm.room_id
    where mm.room_id = r and mm.user_id = auth.uid() and not mm.kicked and mm.left_at is null
      and rr.closed_at is null and rr.expires_at > now();
  if m.id is null then raise exception 'You are not in this room, or it has ended.'; end if;
  return m;
end $$;

-- Records a change. Every change counts as activity, so it also pushes back the idle close.
create function public.bump(r uuid) returns bigint
language sql security definer set search_path = '' as $$
  update public.rooms set rev = rev + 1,
    expires_at = least(ends_at, now() + (select room_idle from public.settings))
  where id = r returning rev
$$;

create function public.slow_down(m uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if (select count(*) from public.messages where member_id = m and created_at > now() - interval '10 seconds') >= 15
    then raise exception 'Too fast. Wait a few seconds.'; end if;
end $$;

-- ---------- what the app calls ----------
create function public.create_room(p_name text, p_nickname text, p_password text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); s public.settings; r public.rooms; b bytea; c text := ''; i int;
  abc constant text := 'abcdefghjkmnpqrstuvwxyz23456789a'; -- 32 symbols, no look-alikes
begin
  if u is null then raise exception 'Not signed in.'; end if;
  select * into s from public.settings;
  perform pg_advisory_xact_lock(727273); -- one creation at a time, so the last slot can't be taken twice
  if (select count(*) from public.rooms where owner = u and closed_at is null and expires_at > now()) >= s.rooms_per_person
    then raise exception 'You already have an open room. End it before creating another.'; end if;
  if (select count(*) from public.rooms where closed_at is null and expires_at > now()) >= s.open_rooms
    then raise exception 'All % rooms are in use. Try again when one closes.', s.open_rooms; end if;
  b := extensions.gen_random_bytes(12);
  for i in 0..11 loop
    c := c || substr(abc, 1 + (get_byte(b, i) & 31), 1);
    if i in (3, 7) then c := c || '-'; end if;
  end loop;
  insert into public.rooms (code, name, owner, ends_at, expires_at)
    values (c, coalesce(nullif(trim(p_name), ''), 'Untitled room'), u, now() + s.room_life, now() + least(s.room_life, s.room_idle)) returning * into r;
  insert into public.room_secrets (room_id, pass_hash) values (r.id,
    case when coalesce(p_password, '') <> '' then extensions.crypt(p_password, extensions.gen_salt('bf', 8)) end);
  insert into public.members (room_id, user_id, nickname) values (r.id, u, trim(p_nickname));
  return jsonb_build_object('room_id', r.id, 'code', c);
end $$;

-- For the start page: how many rooms are free, and the caller's own rooms. Never other people's.
create function public.room_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('max', s.open_rooms, 'room_bytes', s.room_bytes, 'now', now(),
    'open', (select count(*) from public.rooms where closed_at is null and expires_at > now()),
    'next_free', (select min(expires_at) from public.rooms where closed_at is null and expires_at > now()),
    'mine', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'code', r.code, 'name', r.name, 'owner', r.owner = auth.uid()) order by r.created_at)
      from public.rooms r where r.closed_at is null and r.expires_at > now() and public.is_member(r.id)), '[]'))
  from public.settings s
$$;

-- Returns errors as data (not exceptions) so the failed-password counter is kept.
create function public.join_room(p_code text, p_nickname text default null, p_password text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); r public.rooms; x public.room_secrets; m public.members; s public.settings;
begin
  if u is null then raise exception 'Not signed in.'; end if;
  select * into r from public.rooms where code = lower(trim(p_code)) and closed_at is null and expires_at > now();
  if r.id is null then return jsonb_build_object('error', 'gone'); end if;
  select * into m from public.members where room_id = r.id and user_id = u;
  if m.kicked then return jsonb_build_object('error', 'kicked'); end if;
  if m.id is not null and m.left_at is null then return jsonb_build_object('room_id', r.id); end if;
  select * into x from public.room_secrets where room_id = r.id for update;
  if p_nickname is null then
    return jsonb_build_object('error', 'need_info', 'name', r.name, 'needs_password', x.pass_hash is not null);
  end if;
  if x.pass_hash is not null then
    if x.fails_since < now() - interval '10 minutes' then
      update public.room_secrets set fails = 0, fails_since = now() where room_id = r.id; x.fails := 0;
    end if;
    if x.fails >= 20 then return jsonb_build_object('error', 'locked'); end if;
    if extensions.crypt(coalesce(p_password, ''), x.pass_hash) <> x.pass_hash then
      update public.room_secrets set fails = fails + 1 where room_id = r.id;
      return jsonb_build_object('error', 'bad_password');
    end if;
  end if;
  select * into s from public.settings;
  if (select count(*) from public.members where room_id = r.id and not kicked and left_at is null) >= s.people_per_room
    then return jsonb_build_object('error', 'full'); end if;
  if exists (select 1 from public.members where room_id = r.id and not kicked and left_at is null and lower(nickname) = lower(trim(p_nickname)))
    then return jsonb_build_object('error', 'name_taken'); end if;
  insert into public.members (room_id, user_id, nickname) values (r.id, u, trim(p_nickname))
    on conflict (room_id, user_id) do update set nickname = excluded.nickname, left_at = null; -- coming back
  perform public.bump(r.id);
  return jsonb_build_object('room_id', r.id);
end $$;

create function public.sync(p_room uuid, p_since bigint default 0) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r public.rooms; m public.members; s public.settings;
begin
  select * into r from public.rooms where id = p_room;
  select * into m from public.members where room_id = p_room and user_id = auth.uid();
  if r.id is null or m.id is null or m.left_at is not null or r.closed_at is not null or r.expires_at <= now()
    then return jsonb_build_object('status', 'gone'); end if;
  if m.kicked then return jsonb_build_object('status', 'kicked'); end if;
  select * into s from public.settings;
  return jsonb_build_object('status', 'ok', 'now', now(), 'me', m.id, 'is_owner', r.owner = m.user_id,
    'name', r.name, 'code', r.code, 'expires_at', r.expires_at, 'ends_at', r.ends_at, 'rev', r.rev,
    'used', public.room_used(r.id), 'limit', s.room_bytes, 'file_limit', s.file_bytes,
    'members', (select jsonb_agg(jsonb_build_object('id', id, 'nickname', nickname, 'kicked', kicked or left_at is not null,
        'owner', user_id = r.owner) order by joined_at) from public.members where room_id = r.id),
    'messages', coalesce((select jsonb_agg(to_jsonb(q) order by q.rev) from (
      select g.id, g.seq, g.rev, g.member_id, g.created_at, g.deleted,
        case when g.deleted then '' else g.body end as body,
        case when f.id is not null and not g.deleted and f.status = 'ready' then
          jsonb_build_object('path', f.room_id::text || '/' || f.id::text, 'name', f.name, 'size', f.size, 'mime', f.mime) end as file
      from public.messages g left join public.files f on f.id = g.file_id
      where g.room_id = r.id and g.rev > p_since order by g.rev limit 500) q), '[]'));
end $$;

create function public.send_message(p_room uuid, p_body text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.members := public.me_in(p_room); v bigint;
begin
  if trim(coalesce(p_body, '')) = '' then raise exception 'Empty message.'; end if;
  v := public.bump(p_room);
  perform public.slow_down(m.id);
  if (select count(*) from public.messages where room_id = p_room) >= (select messages_per_room from public.settings)
    then raise exception 'This room is full of messages. Start a new one.'; end if;
  insert into public.messages (room_id, member_id, body, rev) values (p_room, m.id, p_body, v);
end $$;

create function public.start_upload(p_room uuid, p_name text, p_size bigint, p_mime text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.members := public.me_in(p_room); s public.settings; f public.files; used bigint;
begin
  select * into s from public.settings;
  if p_size is null or p_size <= 0 then raise exception 'That file is empty.'; end if;
  if p_size > s.file_bytes then raise exception 'Files can be up to % MB.', s.file_bytes / 1048576; end if;
  perform pg_advisory_xact_lock(727274); -- one reservation at a time, so two uploads can't share the last space
  used := public.room_used(p_room);
  if used + p_size > s.room_bytes then
    raise exception 'Not enough space: % MB left in this room.', trunc(greatest(s.room_bytes - used, 0) / 1048576.0, 1); end if;
  if public.total_used() + p_size > s.total_bytes then
    raise exception 'The service is out of space right now. Try again after other rooms expire.'; end if;
  if (select count(*) from public.files where user_id = m.user_id and status = 'pending') >= 10
    then raise exception 'Too many uploads at once.'; end if;
  insert into public.files (room_id, member_id, user_id, name, mime, size)
    values (p_room, m.id, m.user_id, left(p_name, 200), left(coalesce(nullif(p_mime, ''), 'application/octet-stream'), 100), p_size)
    returning * into f;
  perform public.bump(p_room);
  return jsonb_build_object('file_id', f.id, 'path', p_room::text || '/' || f.id::text);
end $$;

create function public.finish_upload(p_file uuid, p_body text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare f public.files; m public.members; actual bigint; v bigint;
begin
  select * into f from public.files where id = p_file and user_id = auth.uid() and status = 'pending' for update;
  if f.id is null then raise exception 'Upload not found.'; end if;
  m := public.me_in(f.room_id);
  select (metadata->>'size')::bigint into actual from storage.objects
    where bucket_id = 'rooms' and name = f.room_id::text || '/' || f.id::text;
  if actual is null then raise exception 'The file did not arrive. Try again.'; end if;
  v := public.bump(f.room_id);
  if actual > f.size then
    update public.files set status = 'deleted' where id = f.id;
    return jsonb_build_object('error', 'The file was larger than announced, so it was removed.');
  end if;
  update public.files set status = 'ready', size = actual where id = f.id;
  insert into public.messages (room_id, member_id, body, file_id, rev) values (f.room_id, m.id, coalesce(p_body, ''), f.id, v);
  return jsonb_build_object('ok', true);
end $$;

-- Called every minute during a slow upload, so the room doesn't close underneath it.
create function public.keep_upload(p_file uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r uuid := (select room_id from public.files where id = p_file and user_id = auth.uid()
  and status = 'pending' and created_at > now() - interval '1 hour');
begin
  if r is null then return; end if;
  perform public.me_in(r); perform public.bump(r);
end $$;

create function public.cancel_upload(p_file uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r uuid;
begin
  update public.files set status = 'deleted' where id = p_file and user_id = auth.uid() and status = 'pending' returning room_id into r;
  if r is not null then perform public.bump(r); end if;
end $$;

create function public.delete_message(p_message uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare g public.messages; m public.members;
begin
  select * into g from public.messages where id = p_message;
  if g.id is null then raise exception 'Message not found.'; end if;
  m := public.me_in(g.room_id);
  if g.member_id <> m.id and not exists (select 1 from public.rooms where id = g.room_id and owner = m.user_id)
    then raise exception 'Only the sender or the room creator can delete this.'; end if;
  update public.files set status = 'deleted' where id = g.file_id;
  update public.messages set deleted = true, body = '', rev = public.bump(g.room_id) where id = g.id;
end $$;

create function public.kick_member(p_member uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare t public.members; m public.members;
begin
  select * into t from public.members where id = p_member;
  if t.id is null then raise exception 'Person not found.'; end if;
  m := public.me_in(t.room_id);
  if not exists (select 1 from public.rooms where id = t.room_id and owner = m.user_id) or t.id = m.id
    then raise exception 'Only the room creator can remove people.'; end if;
  update public.members set kicked = true where id = t.id;
  perform public.bump(t.room_id);
end $$;

create function public.report_message(p_message uuid, p_reason text default '') returns void
language plpgsql security definer set search_path = '' as $$
declare g public.messages; m public.members;
begin
  select * into g from public.messages where id = p_message and not deleted;
  if g.id is null then raise exception 'Message not found.'; end if;
  m := public.me_in(g.room_id);
  insert into public.reports (room_id, room_name, reporter, message_id, author, nickname, body, file_name, reason)
    select g.room_id, r.name, m.user_id, g.id, a.user_id, a.nickname, g.body, f.name, left(p_reason, 500)
    from public.rooms r join public.members a on a.id = g.member_id left join public.files f on f.id = g.file_id
    where r.id = g.room_id
  on conflict do nothing;
end $$;

create function public.end_room(p_room uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.rooms set closed_at = now(), rev = rev + 1 where id = p_room and owner = auth.uid() and closed_at is null;
  if not found then raise exception 'Only the room creator can end it.'; end if;
end $$;

-- The last person out closes the room. If the creator leaves first, whoever joined earliest takes over.
create function public.leave_room(p_room uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.members; heir uuid;
begin
  perform 1 from public.rooms where id = p_room for update; -- two people leaving at once take turns
  m := public.me_in(p_room);
  update public.members set left_at = now() where id = m.id;
  select user_id into heir from public.members where room_id = p_room and not kicked and left_at is null order by joined_at limit 1;
  if heir is null then
    update public.rooms set closed_at = now(), rev = rev + 1 where id = p_room;
  else
    update public.rooms set owner = heir, rev = rev + 1 where id = p_room and owner = m.user_id;
    if not found then update public.rooms set rev = rev + 1 where id = p_room; end if;
  end if;
end $$;

-- ---------- cleanup (service role only; called by the cleanup edge function) ----------
create function public.purge_list() returns setof text
language sql stable security definer set search_path = '' as $$
  select o.name from storage.objects o
  left join public.files f on o.name = f.room_id::text || '/' || f.id::text
  left join public.rooms r on r.id = f.room_id
  where o.bucket_id = 'rooms' and (f.id is null or f.status = 'deleted' or r.closed_at is not null
    or r.expires_at <= now() or (f.status = 'pending' and f.created_at < now() - interval '1 hour'))
  limit 500
$$;

create function public.purge_done() returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.files f using public.rooms r where r.id = f.room_id
    and (f.status = 'deleted' or r.closed_at is not null or r.expires_at <= now()
      or (f.status = 'pending' and f.created_at < now() - interval '1 hour'))
    and not exists (select 1 from storage.objects o where o.bucket_id = 'rooms'
      and o.name = f.room_id::text || '/' || f.id::text);
  -- Message text goes right away, even if a file is still waiting to be removed.
  delete from public.messages g using public.rooms r
    where r.id = g.room_id and (r.closed_at is not null or r.expires_at <= now());
  delete from public.rooms r where (r.closed_at is not null or r.expires_at <= now())
    and not exists (select 1 from public.files f where f.room_id = r.id);
  delete from auth.users u where u.is_anonymous and u.created_at < now() - interval '2 days'
    and not exists (select 1 from public.members m where m.user_id = u.id);
end $$;

-- ---------- grants ----------
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.is_member(uuid), public.can_upload(text), public.can_read_file(text),
  public.create_room(text,text,text), public.join_room(text,text,text), public.sync(uuid,bigint),
  public.send_message(uuid,text), public.start_upload(uuid,text,bigint,text), public.finish_upload(uuid,text),
  public.cancel_upload(uuid), public.keep_upload(uuid), public.leave_room(uuid), public.delete_message(uuid), public.kick_member(uuid),
  public.report_message(uuid,text), public.end_room(uuid) to authenticated;
grant execute on function public.room_status() to anon, authenticated;
grant execute on function public.purge_list(), public.purge_done() to service_role;
grant select (id, rev) on public.rooms to authenticated;
create policy "members see their room" on public.rooms for select to authenticated using (public.is_member(id));

-- ---------- storage and realtime ----------
insert into storage.buckets (id, name, public, file_size_limit) values ('rooms', 'rooms', false, 26214400);
create policy "upload reserved files" on storage.objects for insert to authenticated
  with check (bucket_id = 'rooms' and public.can_upload(name));
create policy "read room files" on storage.objects for select to authenticated
  using (bucket_id = 'rooms' and public.can_read_file(name));
alter publication supabase_realtime add table public.rooms;
