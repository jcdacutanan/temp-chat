# Temp Chat

Temporary chat rooms: create a room, share its link, swap messages and files. At most 3 rooms are open at once, with 300 MB each. A room is deleted when its creator deletes it, when the last person leaves, after 5 minutes without activity, or after 24 hours.

- `docs/`: the website (static, served by GitHub Pages)
- `supabase/schema.sql`: tables, access rules and limits (change limits in the `settings` table; the 25 MB file cap is also set on the storage bucket)
- `supabase/functions/cleanup`: deletes expired rooms and files; `cron.sql` runs it within a minute of a room closing
- `supabase/push.sql` and `supabase/functions/push`: phone notifications (web push); the signing keys are made on first use and stay in the database
- `test/`: `npm test`, with `PGHOST`, `PGPORT` and `PGUSER` pointing to a local Postgres and Playwright installed

Setup: run `schema.sql`, turn on anonymous sign-ins, deploy `cleanup` and `push` without JWT verification, run `cron.sql`
and `push.sql` with the project ref filled in (including the last line of `push.sql`), then put the project URL and publishable key in `docs/config.js`.
Reports from users land in the `reports` table.
