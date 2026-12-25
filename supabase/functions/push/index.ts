// GET: the public key browsers need to subscribe. POST {message}: notify the room about it.
// Deploy with JWT verification off: the database calls it, and each message is only ever sent once.
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SITE = "https://jcdacutanan.github.io/temp-chat/"; // contact address push services ask for
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
};
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function keys() {
  const read = () => db.from("push_keys").select("public_key, private_key").maybeSingle();
  let { data, error } = await read();
  if (error) throw error;
  if (!data) {
    const k = webpush.generateVAPIDKeys();
    // If two first calls race, the primary key keeps one pair and both read that one.
    await db.from("push_keys").insert({ public_key: k.publicKey, private_key: k.privateKey });
    ({ data, error } = await read());
    if (error || !data) throw error ?? new Error("no push keys");
  }
  return data;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  try {
    if (req.method === "GET") return reply({ key: (await keys()).public_key });
    const { message } = await req.json().catch(() => ({}));
    if (!/^[0-9a-f-]{36}$/.test(message ?? "")) return reply({ ok: false }, 400);
    const { data: n, error } = await db.rpc("claim_push", { p_message: message });
    if (error) throw error;
    if (!n?.targets.length) return reply({ ok: true });
    const k = await keys(), gone: string[] = [], seen: Record<string, number> = {};
    const payload = JSON.stringify({ title: n.title, body: n.body, code: n.code });
    await Promise.all(n.targets.map(async (t: { id: string; endpoint: string; p256dh: string; auth: string }) => {
      try {
        const r = webpush.generateRequestDetails({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } }, payload, {
          vapidDetails: { subject: SITE, publicKey: k.public_key, privateKey: k.private_key }, TTL: 3600, urgency: "high",
        });
        const { "Content-Length": _, ...headers } = r.headers as Record<string, string>;
        const res = await fetch(r.endpoint, { method: "POST", headers, body: r.body, redirect: "manual", signal: AbortSignal.timeout(10000) });
        await res.body?.cancel();
        seen[res.status] = (seen[res.status] ?? 0) + 1;
        if (res.status === 404 || res.status === 410) gone.push(t.id);
      } catch (e) {
        seen.error = (seen.error ?? 0) + 1;
        console.error("send failed", (e as Error).message);
      }
    }));
    if (gone.length) await db.rpc("drop_push", { p_ids: gone });
    console.log("push results", JSON.stringify(seen));
    return reply({ ok: true });
  } catch (e) {
    console.error(e);
    return reply({ ok: false }, 500);
  }
});
