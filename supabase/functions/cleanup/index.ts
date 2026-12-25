// Deletes files and rooms that are over. Deploy with JWT verification off: it takes no
// input and only removes what has already expired, so extra calls are harmless.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  try {
    for (let i = 0; i < 10; i++) {
      const { data, error } = await db.rpc("purge_list");
      if (error) throw error;
      if (!data.length) break;
      const removed = await db.storage.from("rooms").remove(data);
      if (removed.error) throw removed.error;
    }
    const { error } = await db.rpc("purge_done");
    if (error) throw error;
    return Response.json({ ok: true }, { headers: cors });
  } catch (e) {
    console.error(e);
    return Response.json({ ok: false }, { status: 500, headers: cors });
  }
});
