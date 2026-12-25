import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import pg from "pg";
export async function start(port, conn) {
  const pool = new pg.Pool(conn), blobs = new Map(), root = path.resolve("docs");
  const as = async (role, uid, fn) => { const c = await pool.connect(); try { await c.query("begin"); await c.query("select set_config('request.jwt.claim.sub',$1,true)", [uid || ""]); await c.query("set local role " + role); const r = await fn(c); await c.query("commit"); return r; } catch (e) { await c.query("rollback"); throw e; } finally { c.release(); } };
  const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const uidOf = q => { try { return JSON.parse(Buffer.from(q.headers.authorization.split(".")[1], "base64url")).sub; } catch { return null; } };
  const rpc = (role, uid, fn, a = {}) => as(role, uid, async c => { const k = Object.keys(a); return (await c.query(`select to_jsonb(x) v from public.${fn}(${k.map((n, i) => `${n} => $${i + 1}`)}) x`, k.map(n => a[n]))).rows.map(r => r.v); });
  const cleanup = async () => { for (const p of await rpc("service_role", null, "purge_list")) { await pool.query("delete from storage.objects where name=$1", [p]); blobs.delete(p); } await rpc("service_role", null, "purge_done"); };
  const srv = http.createServer(async (q, s) => {
    const u = new URL(q.url, "http://x"), send = (c, o) => { s.writeHead(c, { "content-type": "application/json" }); s.end(JSON.stringify(o ?? null)); };
    const parts = []; for await (const d of q) parts.push(d); const body = Buffer.concat(parts), uid = uidOf(q);
    try {
      if (u.pathname === "/auth/v1/signup") { const { rows: [r] } = await pool.query("insert into auth.users default values returning id"); const exp = Math.floor(Date.now() / 1000) + 3600; return send(200, { access_token: `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: r.id, exp, role: "authenticated" })}.c2ln`, token_type: "bearer", expires_in: 3600, expires_at: exp, refresh_token: "r", user: { id: r.id, is_anonymous: true, aud: "authenticated" } }); }
      if (u.pathname.startsWith("/rest/v1/rpc/")) { const fn = u.pathname.slice(13); if (!/^\w+$/.test(fn)) return send(404); return send(200, (await rpc(uid ? "authenticated" : "anon", uid, fn, JSON.parse(body || "{}")))[0]); }
      if (u.pathname === "/functions/v1/cleanup") { await cleanup(); return send(200, { ok: true }); }
      if (u.pathname === "/functions/v1/push") return send(200, { key: "B" + "A".repeat(86) });
      let m;
      if (m = u.pathname.match(/^\/storage\/v1\/object\/sign\/rooms\/(.+)/)) { if (q.method === "GET") { if (!blobs.has(m[1])) return send(404); const b = blobs.get(m[1]), h = { "content-type": b.type }; if (u.searchParams.has("download")) h["content-disposition"] = `attachment; filename="${u.searchParams.get("download")}"`; s.writeHead(200, h); return s.end(b.body); }
        const r = await as("authenticated", uid, c => c.query("select 1 from storage.objects where bucket_id='rooms' and name=$1", [m[1]])); return r.rowCount ? send(200, { signedURL: `/object/sign/rooms/${m[1]}?token=t` }) : send(400, { message: "Object not found" }); }
      if (m = u.pathname.match(/^\/storage\/v1\/object\/rooms\/(.+)/)) { await as("authenticated", uid, c => c.query("insert into storage.objects(bucket_id,name,metadata) values('rooms',$1,$2) returning *", [m[1], { size: body.length }])); blobs.set(m[1], { body, type: q.headers["content-type"] }); return send(200, { Key: m[1] }); }
      if (u.pathname === "/config.js") { s.writeHead(200, { "content-type": "text/javascript" }); return s.end('window.CONFIG={url:location.origin,key:"test"}'); }
      const f = path.join(root, u.pathname === "/" ? "index.html" : u.pathname); if (!f.startsWith(root) || !fs.existsSync(f)) return send(404);
      s.writeHead(200, { "content-type": { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png" }[path.extname(f)] || "application/json" }); s.end(fs.readFileSync(f));
    } catch (e) { send(400, { message: e.message, code: e.code }); }
  });
  await new Promise(r => srv.listen(port, r)); return { pool, blobs, rpc, as, cleanup, stop: () => { srv.closeAllConnections(); srv.close(); return pool.end(); } };
}
