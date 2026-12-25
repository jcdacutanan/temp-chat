// Live check against the published site: node test/live.mjs [site url]. Uses one room and ends it.
import assert from "node:assert/strict"; import fs from "node:fs"; import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const url = process.argv[2] || "https://jcdacutanan.github.io/temp-chat/", MB = 1048576, t0 = Date.now();
const ok = t => console.log("ok", ((Date.now() - t0) / 1000).toFixed(1) + "s", t);
fs.mkdirSync("test/shots", { recursive: true });
const b = await chromium.launch(), errs = [], ws = { A: 0, B: 0 }; let A, B, made = false;
const phone = async (n, dark) => { const c = await b.newContext({ viewport: { width: 390, height: 780 }, colorScheme: dark ? "dark" : "light", acceptDownloads: true }); const p = await c.newPage(); p.setDefaultTimeout(15000);
  p.on("pageerror", e => errs.push(n + ": " + e.message)); p.on("response", r => { if (r.status() >= 400) console.log(n, r.status(), r.url().slice(0, 110)); });
  p.on("websocket", w => w.on("framereceived", f => { if (String(f.payload).includes("postgres_changes") && String(f.payload).includes("UPDATE")) ws[n]++; })); return p; };
try {
  A = await phone("A"); B = await phone("B", true);
  await A.goto(url); await A.waitForSelector("text=/of 3 rooms available/"); console.log("  ", await A.textContent("#sl-text"));
  await A.fill("#c-name", "Live test"); await A.fill("#c-nick", "Ana"); await A.fill("#c-pass", "beach"); await A.click("#create .primary"); await A.waitForSelector("#d-share[open]"); made = true;
  const code = await A.textContent("#d-code"); await A.click("#d-share .plain"); ok("room created without an account");
  await A.fill("#text", "Sent before Ben joined"); await A.click("#send .primary"); await A.waitForSelector("text=Sent before Ben");
  await B.goto(url + "#" + code); await B.fill("#j-nick", "Ben"); await B.fill("#j-pass", "wrong"); await B.click("#joinform .primary"); await B.waitForSelector("#toast:has-text('Wrong password')");
  await B.fill("#j-pass", "beach"); await B.click("#joinform .primary"); await B.waitForSelector("text=Sent before Ben"); ok("second phone joined by link, wrong password refused, history shown");
  await B.waitForTimeout(4000);
  const times = []; for (const [from, to, m] of [[A, B, "one"], [B, A, "two"], [A, B, "three"]]) { await from.fill("#text", "ping " + m); const s = Date.now(); await from.click("#send .primary"); await to.waitForSelector("text=ping " + m); times.push(Date.now() - s); await to.waitForTimeout(700); }
  ok("messages both ways, ms: " + times.join(", ") + " | instant-update events A/B: " + ws.A + "/" + ws.B);
  const data = Buffer.alloc(3 * MB, "temp chat "); await B.setInputFiles("#file", [{ name: "notes.txt", mimeType: "text/plain", buffer: data }, { name: "pic.png", mimeType: "image/png", buffer: await A.screenshot() }]);
  await A.waitForSelector("text=notes.txt"); await A.waitForFunction(() => { const i = document.querySelector("#log img"); return i && i.naturalWidth > 0; }); await A.waitForFunction(() => /^296\.\d MB of 300 MB left$/.test(document.getElementById("s-text").textContent)); console.log("  ", await A.textContent("#s-text"));
  const [d] = await Promise.all([A.waitForEvent("download"), A.locator("li:has-text('notes.txt') button:text('Download')").click()]); assert.equal(d.suggestedFilename(), "notes.txt"); assert.ok(fs.readFileSync(await d.path()).equals(data)); ok("file and picture shared, storage bar updated, download identical");
  await A.screenshot({ path: "test/shots/live-a.png" }); await B.screenshot({ path: "test/shots/live-b.png" });
  await A.locator("li:has-text('notes.txt') button:text('Delete')").click(); await A.click("#a-yes"); await B.waitForSelector(".gone"); await A.waitForFunction(() => /^299/.test(document.getElementById("s-text").textContent)); ok("deleted file freed its space");
  await B.reload(); await B.waitForSelector("text=ping three"); ok("reload stays in the room");
  await A.click("#b-people"); await A.click("#end"); await A.click("#a-yes"); await A.waitForSelector("text=Room ended"); made = false; await B.waitForSelector("text=This room has ended"); ok("ending the room closed it on both phones");
  assert.deepEqual(errs, []); console.log("all passed");
} catch (e) { console.log("FAILED", e.message, "| toast A:", await A?.textContent("#toast"), "| toast B:", await B?.textContent("#toast").catch(() => ""), errs);
  if (made) { await A.evaluate(() => document.querySelectorAll("dialog[open]").forEach(d => d.close())); await A.click("#b-people").catch(() => {}); await A.click("#end").catch(() => {}); await A.click("#a-yes").catch(() => {}); await A.waitForTimeout(2000); } process.exitCode = 1;
} finally { await b.close(); }
