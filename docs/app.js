{
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const mb = n => n >= 1048576 ? (Math.floor(n / 104857.6) / 10).toFixed(1).replace(/\.0$/, "") + " MB" : n >= 1024 ? Math.round(n / 1024) + " KB" : n + " B";
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
const IMAGES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const PREVIEW_MAX = 1048576; // larger pictures wait for a tap, to save monthly download allowance
const CODE = /[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/;

let toastTimer;
const toast = t => { $("toast").textContent = t; clearTimeout(toastTimer); toastTimer = setTimeout(() => $("toast").textContent = "", 4500); };
const show = id => { if (id === "home") setTimeout(slots); for (const v of ["home", "join", "over", "room"]) $(v).hidden = v !== id; };
const over = (title, text) => { leave(); $("o-title").textContent = title; $("o-text").textContent = text; show("over"); };

const cfg = window.CONFIG, ready = !!(cfg.url && cfg.key);
const sb = ready && supabase.createClient(cfg.url, cfg.key);
let signing;
async function signIn() {
  const { data } = await sb.auth.getSession();
  if (data.session) return data.session;
  signing ??= sb.auth.signInAnonymously().finally(() => signing = null);
  const r = await signing;
  if (r.error) throw r.error;
  return r.data.session;
}
async function rpc(name, args) {
  if (!ready) throw new Error("This copy isn't connected to a server yet.");
  await signIn();
  const { data, error } = await sb.rpc(name, args);
  if (error) throw new Error(/fetch/i.test(error.message) ? "No connection. Try again." : error.message);
  return data;
}
const sweep = () => fetch(cfg.url + "/functions/v1/cleanup", { method: "POST" }).catch(() => {}); // the timer catches misses

function ask(title, text, yes, withInput) {
  $("a-title").textContent = title; $("a-text").textContent = text; $("a-yes").textContent = yes;
  $("a-input").hidden = !withInput; $("a-input").value = "";
  const d = $("d-ask"); d.returnValue = ""; d.showModal();
  $("a-yes").onclick = () => d.close("yes"); $("a-no").onclick = () => d.close("");
  return new Promise(r => d.onclose = () => r(d.returnValue === "yes" ? { text: $("a-input").value } : null));
}
async function busy(form, fn) {
  const b = form.querySelector(".primary"); if (b.disabled) return; b.disabled = true;
  try { await fn(); } catch (e) { toast(e.message); } finally { b.disabled = !!form.dataset.full; if (!$("home").hidden) slots(); }
}

// ---------- start page: free rooms ----------
let slotTimer;
async function slots() {
  clearTimeout(slotTimer);
  if (!ready || $("home").hidden) return;
  slotTimer = setTimeout(slots, 20000);
  if (document.hidden) return;
  const { data: s } = await sb.rpc("room_status"); // no sign-in needed just to look
  if (!s) return;
  const free = Math.max(0, s.max - s.open), min = Math.max(1, Math.ceil((Date.parse(s.next_free) - Date.parse(s.now)) / 60000));
  $("sl-text").textContent = free ? `${free} of ${s.max} rooms available, ${mb(s.room_bytes)} each` : `All ${s.max} rooms are in use. One may free up in ${min} min.`;
  $("sl-pips").replaceChildren(...Array.from({ length: s.max }, (_, i) => el("i", i < s.open ? "used" : "")));
  $("sl-mine").replaceChildren(...s.mine.map(r => { const w = el("div", "mineroom"), b = el("button", "", "Back to " + r.name); b.onclick = () => location.hash = r.code; w.append(b);
    if (r.owner) { const d = el("button", "danger", "Delete"); d.onclick = () => deleteRoom(r.id); w.append(d); } return w; }));
  const b = $("create").querySelector(".primary"); $("create").dataset.full = free ? "" : "1"; b.textContent = free ? "Create room" : "No rooms free"; b.disabled = !free;
  $("slots").hidden = false;
}

// ---------- current room ----------
let R = null; // {id, code, rev, state, msgs:Map, channel, timer, ...}
function leave() {
  if (!R) return;
  clearTimeout(R.timer); clearInterval(R.clock); R.ups.forEach(x => x.abort());
  if (R.channel) sb.removeChannel(R.channel);
  R = null; $("log").replaceChildren(); $("ups").replaceChildren(); $("text").value = ""; $("jump").hidden = true;
  document.querySelectorAll("dialog[open]").forEach(d => d.close());
}

async function route() {
  const code = decodeURIComponent(location.hash).toLowerCase().match(CODE)?.[0];
  if (R && R.code === code) return;
  leave();
  if (!code) return show("home");
  try {
    const r = await rpc("join_room", { p_code: code });
    if (!location.hash.includes(code)) return;
    if (r.room_id) return enter(r.room_id, code);
    if (r.error !== "need_info") return joinError(r.error);
    $("j-room").textContent = r.name; $("j-passrow").hidden = !r.needs_password; $("j-pass").required = r.needs_password;
    $("j-pass").value = ""; $("j-nick").value = store.get("nick") || ""; $("joinform").dataset.code = code; show("join");
  } catch (e) { over("Couldn't open the room", e.message); }
}
function joinError(e) {
  if (e === "gone") over("This room isn't here", "It may have been deleted, or closed after 5 minutes without activity. Or the ID is mistyped.");
  else if (e === "kicked") over("You were removed", "The room's creator removed you from this room.");
  else toast({ bad_password: "Wrong password.", locked: "Too many wrong passwords. Try again in 10 minutes.", full: "This room is full.", name_taken: "Someone here already uses that nickname." }[e] || "Couldn't join.");
}

function enter(id, code) {
  leave();
  const room = R = { id, code, rev: 0, msgs: new Map(), nodes: new Map(), urls: new Map(), ups: new Set(), live: false };
  show("room"); $("r-name").textContent = ""; $("r-info").textContent = "Opening…"; $("s-text").textContent = "";
  // The realtime channel only says "something changed"; sync fetches what. A slow poll covers a dropped channel.
  sync(room);
  sb.auth.getSession().then(({ data }) => {
    if (R !== room) return;
    sb.realtime.setAuth(data.session?.access_token);
    room.channel = sb.channel("room-" + id)
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "rooms", filter: "id=eq." + id }, () => sync(room))
      .subscribe(s => { room.live = s === "SUBSCRIBED"; if (R === room) sync(room); });
  });
  room.clock = setInterval(info, 5000);
  bell(); if (pushOn()) subscribe(room).catch(() => {});
}

async function sync(room) {
  if (room.syncing) { room.again = true; return; }
  room.syncing = true; clearTimeout(room.timer);
  try {
    let page;
    do {
      room.again = false;
      page = await rpc("sync", { p_room: room.id, p_since: room.rev });
      if (R !== room) return;
      if (page.status === "gone") return over("This room was deleted", "Someone deleted it, or it had no activity for 5 minutes. Its messages and files are gone.");
      if (page.status === "kicked") return joinError("kicked");
      const first = !room.state; room.state = page; room.skew = Date.parse(page.now) - Date.now();
      for (const m of page.messages) { room.msgs.set(m.id, m); room.rev = Math.max(room.rev, m.rev); }
      draw(page.messages, first);
    } while (page.messages.length === 500 || room.again);
    room.offline = false;
  } catch { room.offline = true; }
  finally {
    room.syncing = false;
    if (R === room) { info(); room.timer = setTimeout(() => sync(room), room.live ? 20000 : 3000); }
  }
}

function info() {
  if (!R) return;
  if (!R.state) { $("r-info").textContent = R.offline ? "No connection. Retrying…" : "Opening…"; return; }
  const s = R.state, secs = Math.max(0, Date.parse(s.expires_at) - Date.now() - R.skew) / 1000, last = s.expires_at === s.ends_at;
  if (!secs && !R.syncing) sync(R);
  const n = s.members.filter(m => !m.kicked).length, when = secs > 60 ? Math.ceil(secs / 60) + " min" : Math.ceil(secs / 5) * 5 + " s";
  $("r-info").textContent = R.offline ? "No connection. Retrying…" : `${n} ${n === 1 ? "person" : "people"}, deletes in ${when}${last ? "" : " if quiet"}`;
  $("r-info").classList.toggle("soon", secs <= 60);
}

function draw(changed, first) {
  const s = R.state, log = $("log"), near = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  $("r-name").textContent = s.name; $("b-delete").hidden = !s.is_owner;
  const free = Math.max(0, s.limit - s.used), pct = Math.min(100, s.used / s.limit * 100);
  $("s-text").textContent = `${mb(free)} of ${mb(s.limit)} left`; $("s-fill").style.width = pct + "%";
  const track = $("s-fill").parentNode; track.classList.toggle("low", pct > 85); track.setAttribute("aria-valuenow", Math.round(pct));
  let theirs = false;
  for (const m of changed) {
    const node = bubble(m), old = R.nodes.get(m.id);
    if (old) old.replaceWith(node);
    else {
      const next = [...log.children].reverse().find(c => +c.dataset.seq < m.seq);
      next ? next.after(node) : log.prepend(node);
      if (m.member_id !== s.me) theirs = true;
    }
    R.nodes.set(m.id, node);
  }
  log.querySelector(".empty")?.remove();
  if (!R.msgs.size) log.append(el("li", "empty", "Nothing here yet. Share the room, then say hello or drop in a file."));
  if (changed.length && (first || near || !theirs)) { log.scrollTop = log.scrollHeight; $("jump").hidden = true; }
  else if (theirs) $("jump").hidden = false;
  if ($("d-people").open) people();
}

function linked(box, text) {
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/g)) {
    box.append(text.slice(at, m.index));
    const a = el("a", "", m[0]); a.href = m[0]; a.target = "_blank"; a.rel = "noopener noreferrer nofollow"; box.append(a); at = m.index + m[0].length;
  }
  box.append(text.slice(at));
}
async function signed(path, download) {
  const { data, error } = await sb.storage.from("rooms").createSignedUrl(path, 300, download ? { download } : undefined);
  if (error) throw new Error("That file is no longer available."); return data.signedUrl;
}
function bubble(m) {
  const s = R.state, room = R, mine = m.member_id === s.me, li = el("li", mine ? "mine" : ""); li.dataset.seq = m.seq;
  const who = el("div", "who"), author = s.members.find(p => p.id === m.member_id);
  who.append(el("span", "", (mine ? "You" : author?.nickname || "Someone") + " · " + new Date(m.created_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })));
  const box = el("div", "bub" + (m.deleted ? " gone" : ""));
  if (m.deleted) box.textContent = "Deleted";
  else {
    if (mine || s.is_owner) act(who, "Delete", async () => { if (await ask("Delete this?", "It disappears for everyone in the room.", "Delete")) { await rpc("delete_message", { p_message: m.id }); sync(room); if (m.file) sweep(); } });
    if (!mine) act(who, "Report", async () => { const a = await ask("Report this?", "A copy of the text and file name goes to the person running this site, and is kept after the room ends.", "Report", true); if (a) { await rpc("report_message", { p_message: m.id, p_reason: a.text }); toast("Reported."); } });
    if (m.file) {
      const f = m.file;
      if (IMAGES.includes(f.mime)) {
        const pic = async () => { const u = room.urls.get(f.path) || await signed(f.path); room.urls.set(f.path, u); const i = el("img"); i.alt = f.name; i.onload = () => { const l = $("log"); if (l.scrollHeight - l.scrollTop - l.clientHeight < i.clientHeight + 100) l.scrollTop = l.scrollHeight; }; i.src = u; box.prepend(i); };
        if (f.size <= PREVIEW_MAX) pic().catch(() => {}); else { const b = el("button", "", "Show picture"); b.onclick = () => pic().then(() => b.remove(), e => toast(e.message)); box.append(b); }
      }
      const row = el("div", "fil"), t = el("div"); t.append(el("b", "", f.name), el("small", "", mb(f.size)));
      const b = el("button", "", "Download");
      b.onclick = async () => { b.disabled = true; try { const a = el("a"); a.href = await signed(f.path, f.name); a.click(); } catch (e) { toast(e.message); } b.disabled = false; };
      row.append(t, b); box.append(row);
    }
    if (m.body) linked(box, m.body);
  }
  li.append(who, box); return li;
}
const act = (where, label, fn) => { const b = el("button", "", label); b.onclick = () => fn().catch(e => toast(e.message)); where.append(b); };

function people() {
  $("plist").replaceChildren(...R.state.members.filter(p => !p.kicked).map(p => {
    const li = el("li"); li.append(el("span", "", p.nickname + (p.id === R.state.me ? " (you)" : "") + (p.owner ? ", creator" : "")));
    if (R.state.is_owner && p.id !== R.state.me) act(li, "Remove", async () => {
      const room = R;
      if (await ask(`Remove ${p.nickname}?`, "They lose access on this device. Without a room password they could come back from another one.", "Remove")) { await rpc("kick_member", { p_member: p.id }); sync(room); }
    });
    return li;
  }));
  $("end").hidden = !R.state.is_owner;
}

// ---------- notifications ----------
// One switch per device: once on, every room opened here is covered.
const iphone = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installed = matchMedia("(display-mode:standalone)").matches || navigator.standalone === true;
const canPush = isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const pushOn = () => canPush && Notification.permission === "granted" && store.get("push") === "on";
$("ios").hidden = !(iphone && !installed);
function bell() {
  $("bell").hidden = !canPush || pushOn() || Notification.permission === "denied" || !!store.get("push");
  $("bell-text").textContent = "Get a notification when someone posts?";
  $("notify").hidden = !canPush; $("notify").textContent = pushOn() ? "Turn off notifications" : "Turn on notifications";
}
async function subscribe(room) {
  const reg = await navigator.serviceWorker.ready;
  let s = await reg.pushManager.getSubscription();
  if (!s) {
    const r = await fetch(cfg.url + "/functions/v1/push"); if (!r.ok) throw new Error("Couldn't turn on notifications. Try again.");
    const { key } = await r.json();
    try { s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)) }); }
    catch { throw new Error("This browser couldn't turn on notifications."); }
  }
  const { endpoint, keys } = s.toJSON();
  await rpc("save_push", { p_room: room.id, p_endpoint: endpoint, p_p256dh: keys.p256dh, p_auth: keys.auth });
}
async function turnOn() {
  const room = R, p = await Notification.requestPermission();
  if (p === "denied") { bell(); return toast("Notifications are blocked. Allow them for this site in your browser or phone settings."); }
  if (p !== "granted" || !room) return;
  await subscribe(room); store.set("push", "on"); bell(); toast("Notifications are on.");
}
async function turnOff() {
  store.set("push", "off"); bell();
  const s = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  if (s) { await rpc("remove_push", { p_endpoint: s.endpoint }).catch(() => {}); await s.unsubscribe(); }
  toast("Notifications are off.");
}
$("bell-on").onclick = () => turnOn().catch(e => toast(e.message));
$("bell-no").onclick = () => { store.set("push", "off"); bell(); };
$("notify").onclick = () => (pushOn() ? turnOff() : turnOn()).catch(e => toast(e.message));
if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", e => {
  if (e.data.watching) e.ports[0].postMessage(!document.hidden && R?.code === e.data.watching);
  else if (e.data.open) location.hash = e.data.open;
});

// ---------- uploads ----------
async function upload(files) {
  const room = R; if (!room?.state) return;
  for (const f of files) {
    if (R !== room) return;
    const s = room.state;
    if (f.size > s.file_limit) { toast(`${f.name} is ${mb(f.size)}. Files can be up to ${mb(s.file_limit)}.`); continue; }
    if (f.size > s.limit - s.used) { toast(`${f.name} doesn't fit: ${mb(Math.max(0, s.limit - s.used))} left in this room.`); continue; }
    const row = el("div", "up"), bar = el("progress"), stop = el("button", "", "Cancel"); bar.max = 1; bar.value = 0;
    row.append(el("span", "", f.name), bar, stop); $("ups").append(row);
    const xhr = new XMLHttpRequest(); room.ups.add(xhr); let id, keep, cancelled = false;
    stop.onclick = () => { cancelled = true; xhr.abort(); };
    try {
      const r = await rpc("start_upload", { p_room: room.id, p_name: f.name, p_size: f.size, p_mime: f.type }); id = r.file_id;
      keep = setInterval(() => rpc("keep_upload", { p_file: id }).catch(() => {}), 60000);
      const session = await signIn();
      if (cancelled || R !== room) throw new Error("Upload cancelled.");
      await new Promise((ok, no) => {
        xhr.upload.onprogress = e => { if (e.lengthComputable) bar.value = e.loaded / e.total; };
        xhr.onload = () => xhr.status < 300 ? ok() : no(new Error("Upload failed. Try again."));
        xhr.onerror = () => no(new Error("Upload failed. Check your connection.")); xhr.onabort = () => no(new Error("Upload cancelled."));
        xhr.open("POST", `${cfg.url}/storage/v1/object/rooms/${r.path}`);
        xhr.setRequestHeader("Authorization", "Bearer " + session.access_token); xhr.setRequestHeader("apikey", cfg.key);
        xhr.setRequestHeader("Content-Type", f.type || "application/octet-stream"); xhr.setRequestHeader("cache-control", "max-age=3600"); xhr.send(f);
      });
      const done = await rpc("finish_upload", { p_file: id }); if (done.error) throw new Error(done.error);
    } catch (e) { toast(e.message); if (id) await rpc("cancel_upload", { p_file: id }).then(sweep, () => {}); }
    finally { clearInterval(keep); room.ups.delete(xhr); row.remove(); if (R === room) await sync(room); }
  }
}

// ---------- controls ----------
$("create").onsubmit = e => { e.preventDefault(); busy(e.target, async () => {
  const nick = $("c-nick").value.trim(); if (!nick) throw new Error("Pick a nickname."); store.set("nick", nick);
  const r = await rpc("create_room", { p_name: $("c-name").value, p_nickname: nick, p_password: $("c-pass").value || null });
  $("c-pass").value = ""; $("c-name").value = ""; enter(r.room_id, r.code); location.hash = r.code; share();
}); };
$("find").onsubmit = e => { e.preventDefault(); const c = $("f-code").value.trim().toLowerCase().match(CODE)?.[0]; if (!c) return toast("That doesn't look like a room ID."); $("f-code").value = ""; location.hash = c; };
$("joinform").onsubmit = e => { e.preventDefault(); busy(e.target, async () => {
  const code = e.target.dataset.code, nick = $("j-nick").value.trim(); if (!nick) throw new Error("Pick a nickname."); store.set("nick", nick);
  const r = await rpc("join_room", { p_code: code, p_nickname: nick, p_password: $("j-pass").value || null });
  r.room_id ? enter(r.room_id, code) : joinError(r.error);
}); };
const home = () => { leave(); history.pushState(null, "", location.pathname); show("home"); };
document.querySelectorAll("[data-home]").forEach(b => b.onclick = home);
$("send").onsubmit = e => { e.preventDefault(); const t = $("text"), body = t.value, room = R; if (!body.trim() || !room) return; busy(e.target, async () => {
  await rpc("send_message", { p_room: room.id, p_body: body }); if (t.value === body) t.value = ""; t.style.height = ""; t.focus(); sync(room);
}); };
$("text").oninput = e => { e.target.style.height = "auto"; e.target.style.height = e.target.scrollHeight + 3 + "px"; };
$("text").onkeydown = e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer:fine)").matches) { e.preventDefault(); $("send").requestSubmit(); } };
$("text").onpaste = e => { if (e.clipboardData.files.length) { e.preventDefault(); upload([...e.clipboardData.files]); } };
$("attach").onclick = () => $("file").click();
$("file").onchange = e => { upload([...e.target.files]); e.target.value = ""; };
$("room").ondragover = e => { e.preventDefault(); $("room").classList.add("drop"); };
$("room").ondragleave = e => { if (!$("room").contains(e.relatedTarget)) $("room").classList.remove("drop"); };
$("room").ondrop = e => { e.preventDefault(); $("room").classList.remove("drop"); upload([...e.dataTransfer.files]); };
$("jump").onclick = () => { $("log").scrollTop = $("log").scrollHeight; $("jump").hidden = true; };
$("log").onscroll = () => { const l = $("log"); if (l.scrollHeight - l.scrollTop - l.clientHeight < 80) $("jump").hidden = true; };
const link = () => location.origin + location.pathname + "#" + R.code;
function share() { const q = qrcode(0, "M"); q.addData(link()); q.make(); $("qr").innerHTML = q.createSvgTag({ scalable: true, margin: 0 }); $("d-code").textContent = R.code; $("native").hidden = !navigator.share; $("d-share").showModal(); }
$("b-share").onclick = share;
$("copy").onclick = () => navigator.clipboard.writeText(link()).then(() => toast("Link copied."), () => toast(link()));
$("native").onclick = () => navigator.share({ title: "Temp Chat", url: link() }).catch(() => {});
$("b-people").onclick = () => { if (R?.state) { people(); $("d-people").showModal(); } };
async function deleteRoom(id) {
  if (!await ask("Delete this room?", "All messages and files are deleted for everyone, right away.", "Delete room")) return;
  try { await rpc("end_room", { p_room: id }); sweep(); over("Room deleted", "Its messages and files are gone for everyone."); } catch (e) { toast(e.message); }
}
$("end").onclick = $("b-delete").onclick = () => deleteRoom(R.id);
$("leave").onclick = async () => {
  const room = R, last = room.state.members.filter(p => !p.kicked).length === 1;
  if (!await ask("Leave this room?", last ? "You're the last one here, so the room and everything in it will be deleted." : "You can come back with the room ID while it's open." + (room.state.is_owner ? " Someone else will take over as creator." : ""), "Leave")) return;
  try { await rpc("leave_room", { p_room: room.id }); if (last) sweep(); home(); toast(last ? "Room deleted." : "You left the room."); } catch (e) { toast(e.message); }
};
addEventListener("hashchange", route); addEventListener("popstate", route);
document.addEventListener("visibilitychange", () => { if (document.hidden) return; R ? sync(R) : slots(); });
$("c-nick").value = store.get("nick") || "";
if ("serviceWorker" in navigator && isSecureContext) navigator.serviceWorker.register("sw.js");
if (!ready) toast("This copy isn't connected to a server yet.");
route();
}
