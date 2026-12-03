// CampusPilot's website and its one small server, on Cloudflare Workers.
//   • Serves the website (the docs/ folder) at campuspilot.clabianco.fyi. (The old studypilot.clabianco.fyi
//     site isn't touched: it keeps running wherever it runs now.)
//   • POST /api/report   "Report a problem" from the extension (only when a student presses Send).
//   • POST /api/suggest  "Your courses also use…": tool names only, counted, nothing about the student.
//   • /admin             your inbox for reports (needs ADMIN_TOKEN, a secret you set in Cloudflare).
// Storage: one D1 database (binding DB). Reports are deleted after 180 days. IP addresses are never stored: a
// one-way hash of the address and the day is used only to stop floods (and is thrown away the next day).

const NEW_HOST = "campuspilot.clabianco.fyi";
// studypilot.clabianco.fyi is NOT served here: the old site stays where it is, unchanged, for older copies.
const OLD_HOSTS = ["www.campuspilot.clabianco.fyi"];
const KEEP_DAYS = 180;
const LIMITS = { report: 8, suggest: 10 }; // per address per day
const KINDS = new Set(["bug", "idea", "other"]);
const PLACES = new Set(["canvas", "panel", "practice", "viewer", "week", "other"]);
const AREAS = ["canvas-theme", "canvas-dashboard", "canvas-calendar", "canvas-modules", "canvas-other", "panel", "practice", "ai", "study-plan", "sync", "gradescope", "jupyter", "videos", "viewer", "my-week", "idea", "other"];

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (OLD_HOSTS.includes(url.hostname)) return Response.redirect(`https://${NEW_HOST}${url.pathname}${url.search}`, 301);
    try {
      if (url.pathname.startsWith("/api/")) return await api(req, env, url, ctx);
      if (url.pathname === "/admin" || url.pathname === "/admin/") return new Response(ADMIN_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", ...SECURITY } });
    } catch (e) {
      return json({ error: "Something went wrong on the report server. Try again later." }, 500, req, env);
    }
    return env.ASSETS.fetch(req);
  },
  // Daily clean-up (Cloudflare "Cron trigger"): old reports and yesterday's flood counters.
  async scheduled(event, env) { await ready(env); await cleanup(env); },
};

const SECURITY = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" };

// ---------- CORS: only CampusPilot itself (the Chrome extension) may send ----------
function allowed(req, env) {
  const origin = req.headers.get("Origin") || "";
  const ids = String(env.EXTENSION_IDS || "fimfldjklciihkiipnncdgkbegkkcdim").split(",").map((s) => s.trim()).filter(Boolean);
  return ids.some((id) => origin === `chrome-extension://${id}`) ? origin : null;
}
function cors(req, env) {
  const o = allowed(req, env);
  return o ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400", Vary: "Origin" } : {};
}
function json(body, status = 200, req = null, env = null, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY, ...(req ? cors(req, env) : {}), ...extra } });
}

// ---------- database ----------
let isReady = false;
async function ready(env) {
  if (isReady) return;
  if (!env.DB) throw new Error("No database: add the D1 binding named DB (see the Cloudflare setup guide).");
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT, text TEXT, email TEXT, version TEXT, details TEXT, picture TEXT, status TEXT DEFAULT 'new', note TEXT)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS reports_at ON reports(at)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS tools (name TEXT PRIMARY KEY, asks INTEGER DEFAULT 0, courses INTEGER DEFAULT 0, first INTEGER, last INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS hits (k TEXT PRIMARY KEY, day TEXT, n INTEGER)`),
  ]);
  // Columns added after the first version (each is added once; "duplicate column" means it's already there).
  for (const col of ["place TEXT", "summary TEXT", "area TEXT", "grp TEXT", "cause TEXT"])
    await env.DB.prepare(`ALTER TABLE reports ADD COLUMN ${col}`).run().catch(() => {});
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS reports_grp ON reports(grp)`).run().catch(() => {});
  isReady = true;
}
async function cleanup(env) {
  const cut = Date.now() - KEEP_DAYS * 864e5;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM reports WHERE at < ?`).bind(cut),
    env.DB.prepare(`DELETE FROM hits WHERE day <> ?`).bind(today()),
  ]);
}
const today = () => new Date().toISOString().slice(0, 10);
async function sha(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** True when this address has sent too many today. Only a hash of (address, day, secret) is kept, for one day. */
async function flooded(req, env, what) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const k = (await sha(`${what}|${ip}|${today()}|${env.HASH_SALT || "campuspilot"}`)).slice(0, 32);
  const row = await env.DB.prepare(`INSERT INTO hits (k, day, n) VALUES (?, ?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n`).bind(k, today()).first();
  return (row?.n || 1) > LIMITS[what];
}
const newId = () => { const a = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; const r = crypto.getRandomValues(new Uint8Array(6)); return [...r].map((x) => a[x % a.length]).join(""); };
const clip = (s, n) => (s == null ? null : String(s).slice(0, n));

// ---------- the API ----------
async function api(req, env, url, ctx) {
  const path = url.pathname.replace(/\/+$/, "");
  if (req.method === "OPTIONS") return new Response(null, { status: allowed(req, env) ? 204 : 403, headers: cors(req, env) });
  if (path === "/api/health") return json({ ok: true });
  if (path.startsWith("/api/admin/")) return admin(req, env, path, url);
  if (req.method !== "POST") return json({ error: "Not found" }, 404);
  if (!allowed(req, env)) return json({ error: "Reports can only be sent from CampusPilot." }, 403);
  const len = Number(req.headers.get("Content-Length") || 0);
  if (len > 2_000_000) return json({ error: "That report is too big. Try a smaller screenshot." }, 413, req, env);
  let body;
  try { body = JSON.parse(await req.text()); } catch { return json({ error: "That report couldn't be read." }, 400, req, env); }
  await ready(env);
  if (Math.random() < 0.02) ctx.waitUntil(cleanup(env).catch(() => {}));

  if (path === "/api/report") {
    if (await flooded(req, env, "report")) return json({ error: "You've sent a lot of reports today. Thanks! Please try again tomorrow." }, 429, req, env);
    const text = clip(body.text, 5000)?.trim();
    if (!text || text.length < 3) return json({ error: "The report was empty." }, 400, req, env);
    const kind = KINDS.has(body.kind) ? body.kind : "other";
    const email = body.email && /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(String(body.email)) ? clip(body.email, 200) : null;
    let details = null;
    if (body.details && typeof body.details === "object") { details = JSON.stringify(body.details); if (details.length > 80_000) details = details.slice(0, 80_000); }
    let picture = null;
    if (typeof body.picture === "string" && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(body.picture) && body.picture.length < 1_400_000) picture = body.picture;
    const id = newId();
    const place = PLACES.has(body.where) ? body.where : null;
    await env.DB.prepare(`INSERT INTO reports (id, at, kind, text, email, version, details, picture, place) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, Date.now(), kind, text, email, clip(body.version, 20), details, picture, place).run();
    // Summarize and group it (Workers AI), then email if that's set up. Neither holds up the student's Send.
    ctx.waitUntil(triage(env, id).catch(() => null).then((t) => notify(env, { id, kind, text, email, version: body.version, hasPicture: !!picture, summary: t?.summary })).catch(() => {}));
    return json({ ok: true, id }, 200, req, env);
  }

  if (path === "/api/suggest") {
    if (await flooded(req, env, "suggest")) return json({ ok: true }, 200, req, env); // quietly ignored
    const tools = (Array.isArray(body.tools) ? body.tools : []).slice(0, 30)
      .map((t) => ({ name: String(t?.name || "").trim(), courses: Math.max(1, Math.min(9, Number(t?.courses) || 1)) }))
      .filter((t) => /^[\w .&/'()+-]{2,40}$/.test(t.name));
    if (!tools.length) return json({ error: "Nothing to note." }, 400, req, env);
    const now = Date.now();
    await env.DB.batch(tools.map((t) => env.DB.prepare(`INSERT INTO tools (name, asks, courses, first, last) VALUES (?, 1, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET asks = asks + 1, courses = courses + excluded.courses, last = excluded.last`).bind(t.name, t.courses, now, now)));
    return json({ ok: true }, 200, req, env);
  }
  return json({ error: "Not found" }, 404, req, env);
}

// ---------- email when a report comes in (optional: see the Cloudflare setup guide) ----------
async function notify(env, r) {
  if (!env.MAIL || !env.NOTIFY_TO || !env.NOTIFY_FROM) return;
  const { EmailMessage } = await import("cloudflare:email");
  const subject = `CampusPilot ${r.kind === "bug" ? "problem" : r.kind} report ${r.id}${r.version ? ` (v${r.version})` : ""}`;
  const lines = [r.summary ? `Summary: ${r.summary}` : "", r.summary ? "" : null, r.text.slice(0, 1500), "", r.email ? `Reply to: ${r.email}` : "No reply address.", r.hasPicture ? "Has a screenshot." : "", `Open: https://${NEW_HOST}/admin#${r.id}`];
  const raw = [`From: CampusPilot reports <${env.NOTIFY_FROM}>`, `To: <${env.NOTIFY_TO}>`, `Subject: ${subject}`, `Message-ID: <${r.id}.${Date.now()}@${NEW_HOST}>`, `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit", "", lines.filter((x) => x != null).join("\r\n")].join("\r\n");
  await env.MAIL.send(new EmailMessage(env.NOTIFY_FROM, env.NOTIFY_TO, raw));
}

// ---------- summaries and groups (Workers AI, optional: binding AI) ----------
// A small model reads each report's own words and technical details, writes one line about it, and puts it in a
// group with earlier reports about the same problem, so 14 reports of one bug show as one line on /admin.
// The report never leaves Cloudflare. Without the AI binding, reports simply aren't summarized.
const MODEL = "@cf/meta/llama-3.1-8b-instruct";
function digest(r) {
  let d = {};
  try { d = JSON.parse(r.details || "{}") || {}; } catch { d = {}; }
  const page = d.canvasPage || {};
  const missing = Object.entries(page.canvasParts || {}).filter(([, v]) => v === false).map(([k]) => k);
  const showing = Object.entries(page.campusPilotShowing || {}).filter(([, v]) => v).map(([k]) => k);
  return [
    `Kind: ${r.kind}. Where: ${r.place || d.where || "not said"}. Version: ${r.version || d.version || "?"}. Browser: ${d.browser || "?"}.`,
    `What the student wrote: """${String(r.text || "").slice(0, 1500)}"""`,
    page.page ? `Canvas page: ${page.page} (${page.path || ""}). CampusPilot theme: ${page.theme || "none"}. CampusPilot parts showing: ${showing.join(", ") || "none"}. Canvas parts NOT found: ${missing.join(", ") || "none"}.${(page.otherThemes || []).length ? ` Other extensions theming this page: ${page.otherThemes.join(", ")}.` : ""}` : "",
    d.withoutCampusPilot ? `Reloaded without CampusPilot: ${d.withoutCampusPilot === "fixed" ? "the problem went away" : d.withoutCampusPilot === "same" ? "the problem stayed" : "not sure"}.` : "",
    d.settings?.look ? `Canvas look: ${JSON.stringify(d.settings.look).slice(0, 300)}` : "",
    (d.errors || []).length ? `Recent errors:\n${d.errors.slice(-6).map((e) => `- [${e.where}] ${e.msg}`).join("\n")}` : "No recent errors.",
    (d.recently || []).length ? `Last steps: ${d.recently.slice(-5).join("; ")}` : "",
    d.ai ? `AI: ${d.ai.provider || "none"}${d.ai.gemini ? " (Gemini key set)" : ""}, waiting for: ${d.ai.waitingFor || "nothing"}.` : "",
    d.onScreen ? `Screen text (numbers hidden): ${String(d.onScreen).slice(0, 500)}` : "",
  ].filter(Boolean).join("\n");
}
async function triage(env, id) {
  if (!env.AI) return null;
  const r = await env.DB.prepare(`SELECT * FROM reports WHERE id = ?`).bind(id).first();
  if (!r) return null;
  const groups = (await env.DB.prepare(`SELECT grp, area, MAX(summary) AS summary, COUNT(*) AS n FROM reports WHERE grp IS NOT NULL AND status <> 'done' AND id <> ? GROUP BY grp ORDER BY MAX(at) DESC LIMIT 25`).bind(id).all()).results || [];
  const prompt = `You triage problem reports and ideas for CampusPilot, a Chrome extension for the Canvas LMS (themes and extra lists on Canvas pages, a side panel with study tools, AI-made practice questions, a weekly study plan).

Report:
${digest(r)}

Open groups so far (reuse one ONLY if this is clearly the same problem or the same request):
${groups.length ? groups.map((g) => `- ${g.grp} [${g.area}] (${g.n}): ${g.summary || ""}`).join("\n") : "(none yet)"}

Reply with ONLY this JSON:
{"summary":"one plain sentence a developer can act on, under 25 words","area":"one of: ${AREAS.join(", ")}","group":"an existing group id, or a new short kebab-case id like midnight-theme-blank-calendar","cause":"the most likely cause in under 15 words, or unknown"}`;
  const out = await env.AI.run(env.AI_MODEL || MODEL, { messages: [{ role: "user", content: prompt }], max_tokens: 220, temperature: 0.2 });
  const txt = String(out?.response ?? out?.result?.response ?? "");
  let o;
  try { o = JSON.parse((txt.match(/\{[\s\S]*\}/) || ["{}"])[0]); } catch { return null; }
  const summary = clip(String(o.summary || "").replace(/\s+/g, " ").trim(), 240) || null;
  const area = AREAS.includes(o.area) ? o.area : "other";
  let grp = String(o.group || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (grp.length < 3) grp = null;
  const cause = clip(String(o.cause || "").trim(), 160) || null;
  await env.DB.prepare(`UPDATE reports SET summary = ?, area = ?, grp = ?, cause = ? WHERE id = ?`).bind(summary, area, grp, cause, id).run();
  return { summary, area, grp, cause };
}

// ---------- admin ----------
async function admin(req, env, path, url) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16) return json({ error: "Set the ADMIN_TOKEN secret first (at least 16 characters; see the Cloudflare setup guide, step 6)." }, 503);
  if (!(await same(token, env.ADMIN_TOKEN))) { await new Promise((r) => setTimeout(r, 400)); return json({ error: "Wrong admin token." }, 401); }
  await ready(env);
  if (path === "/api/admin/reports" && req.method === "GET") {
    await cleanup(env);
    const status = url.searchParams.get("status") || "open";
    const grp = url.searchParams.get("group");
    const conds = [], args = [];
    if (status === "open") conds.push("status <> 'done'"); else if (status !== "all") { conds.push("status = ?"); args.push(status); }
    if (grp) { conds.push("grp = ?"); args.push(grp); }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = (await env.DB.prepare(`SELECT id, at, kind, place, substr(text, 1, 300) AS text, email, version, status, summary, area, grp, picture IS NOT NULL AS pic FROM reports ${where} ORDER BY at DESC LIMIT 200`).bind(...args).all()).results;
    const counts = (await env.DB.prepare(`SELECT status, COUNT(*) AS n FROM reports GROUP BY status`).all()).results;
    const groups = (await env.DB.prepare(`SELECT grp, MAX(area) AS area, COUNT(*) AS n, MAX(at) AS last, MIN(version) AS first_version, MAX(version) AS last_version,
      (SELECT summary FROM reports r2 WHERE r2.grp = reports.grp AND r2.summary IS NOT NULL ORDER BY at DESC LIMIT 1) AS summary
      FROM reports WHERE grp IS NOT NULL AND status <> 'done' GROUP BY grp ORDER BY n DESC, last DESC LIMIT 40`).all()).results;
    return json({ reports: rows, counts, groups, ai: !!env.AI });
  }
  const one = path.match(/^\/api\/admin\/reports\/([A-Z0-9]{4,12})$/);
  if (one && req.method === "GET") {
    const r = await env.DB.prepare(`SELECT * FROM reports WHERE id = ?`).bind(one[1]).first();
    return r ? json(r) : json({ error: "Not found" }, 404);
  }
  if (one && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (b.retriage) return json({ ok: true, triage: await triage(env, one[1]).catch((e) => ({ error: String(e?.message || e) })) });
    if (b.delete) await env.DB.prepare(`DELETE FROM reports WHERE id = ?`).bind(one[1]).run();
    else await env.DB.prepare(`UPDATE reports SET status = COALESCE(?, status), note = COALESCE(?, note) WHERE id = ?`).bind(["new", "seen", "done"].includes(b.status) ? b.status : null, b.note != null ? clip(b.note, 2000) : null, one[1]).run();
    return json({ ok: true });
  }
  const g = path.match(/^\/api\/admin\/groups\/([a-z0-9-]{3,48})$/);
  if (g && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (["new", "seen", "done"].includes(b.status)) await env.DB.prepare(`UPDATE reports SET status = ? WHERE grp = ?`).bind(b.status, g[1]).run();
    return json({ ok: true });
  }
  if (path === "/api/admin/tools") return json({ tools: (await env.DB.prepare(`SELECT * FROM tools ORDER BY asks DESC, last DESC LIMIT 200`).all()).results });
  return json({ error: "Not found" }, 404);
}
async function same(a, b) { const [x, y] = await Promise.all([sha(String(a)), sha(String(b))]); let d = 0; for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i); return d === 0; }

const ADMIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>CampusPilot reports</title><style>
:root{--bg:#fbf8f3;--card:#fff;--ink:#24211d;--muted:#6e675d;--line:#ece5da;--soft:#f4eee4;--accent:#2f6fed;--bad:#b3261e;--good:#1e7b4a}
@media (prefers-color-scheme:dark){:root{--bg:#171614;--card:#211f1c;--ink:#f1ece4;--muted:#a9a196;--line:#353129;--soft:#2a2723;--accent:#7aa2ff;--bad:#ff8a80;--good:#7fd6a3}}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink)}
main{max-width:980px;margin:0 auto;padding:20px 16px 60px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:0 0 8px}.muted{color:var(--muted)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin:12px 0}
button,select,input,textarea{font:inherit;color:inherit}button{background:var(--accent);color:#fff;border:0;border-radius:9px;padding:7px 12px;cursor:pointer}
button.soft{background:transparent;color:var(--ink);border:1px solid var(--line)}button.bad{background:var(--bad)}button.link{background:none;color:var(--accent);padding:0;border:0;text-decoration:underline}
input,select,textarea{background:var(--card);border:1px solid var(--line);border-radius:9px;padding:7px 10px}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.grow{flex:1;min-width:0}
.item{display:flex;gap:12px;padding:10px 0;border-top:1px solid var(--line);cursor:pointer}.item:first-child{border-top:0}
.pill{display:inline-block;font-size:12px;padding:1px 8px;border-radius:99px;border:1px solid var(--line)}.pill.new{background:var(--accent);color:#fff;border-color:transparent}
.sum{font-weight:600}.sum::before{content:"AI: ";color:var(--muted);font-weight:400}
.grp{display:flex;gap:10px;align-items:center;padding:8px 0;border-top:1px solid var(--line)}.grp:first-of-type{border-top:0}.grp .n{font-size:20px;font-weight:700;min-width:2ch;text-align:right}
.facts{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;font-size:14px;margin:10px 0}.facts dt{color:var(--muted)}.facts dd{margin:0}
.ok{color:var(--good)}.no{color:var(--bad)}
pre{white-space:pre-wrap;word-break:break-word;font-size:12px;background:var(--bg);padding:10px;border-radius:9px;max-height:420px;overflow:auto}
img{max-width:100%;border-radius:10px;border:1px solid var(--line)}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 4px;border-top:1px solid var(--line)}
</style></head><body><main>
<h1>CampusPilot reports</h1><p class="muted">Problem reports and ideas sent from the extension, grouped by problem, and the tools students ask for. Reports are deleted after ${KEEP_DAYS} days.</p>
<div id="login" class="card" hidden><b>Admin token</b><p class="muted">The ADMIN_TOKEN secret you set in Cloudflare. It's kept in this browser only.</p>
<div class="row"><input id="tok" type="password" class="grow" autocomplete="current-password" aria-label="Admin token"><button id="go">Open</button></div><p id="err" style="color:var(--bad)"></p></div>
<div id="app" hidden>
<div class="row"><select id="st" aria-label="Show"><option value="open">Open (new and seen)</option><option value="new">New</option><option value="done">Done</option><option value="all">All</option></select>
<span id="filter"></span><span id="counts" class="muted grow"></span><button class="soft" id="out">Sign out</button></div>
<div id="detail"></div>
<div class="card" id="groupsCard"><h2>Problems, grouped</h2><div id="groups"></div></div>
<div class="card"><h2>Reports</h2><div id="list"></div></div>
<div class="card"><h2>Tools students asked for</h2><table id="tools"></table></div></div>
</main><script>
const $=(s)=>document.querySelector(s);let T=localStorage.getItem("cpAdmin")||"",G=null;
const esc=(s)=>String(s??"").replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
async function call(p,o={}){const r=await fetch("/api/admin/"+p,{...o,headers:{Authorization:"Bearer "+T,"Content-Type":"application/json"}});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||r.status);return j}
const when=(t)=>new Date(t).toLocaleString();
const PLACE={canvas:"Canvas page",panel:"panel",practice:"practice",viewer:"slide viewer",week:"My week",other:"somewhere else"};
async function load(){try{const j=await call("reports?status="+$("#st").value+(G?"&group="+encodeURIComponent(G):""));$("#login").hidden=true;$("#app").hidden=false;
$("#counts").textContent=j.counts.map((c)=>c.n+" "+c.status).join(" · ")||"No reports yet";
$("#filter").innerHTML=G?'<span class="pill">group: '+esc(G)+'</span> <button class="link" id="clr">show all</button>':"";if(G)$("#clr").onclick=()=>{G=null;load()};
$("#groups").innerHTML=j.groups.length?j.groups.map((g)=>'<div class="grp"><span class="n">'+g.n+'</span><div class="grow"><div><b>'+esc(g.summary||g.grp)+'</b></div><div class="muted">'+esc(g.grp)+" · "+esc(g.area||"")+" · v"+esc(g.first_version||"?")+(g.last_version&&g.last_version!==g.first_version?"–"+esc(g.last_version):"")+" · last "+when(g.last)+'</div></div><button class="soft" data-g="'+esc(g.grp)+'">Show</button><button data-done="'+esc(g.grp)+'">All done</button></div>').join(""):'<p class="muted">'+(j.ai?"Nothing grouped yet.":"Turn on Workers AI (the AI binding) to have reports summarized and grouped.")+'</p>';
document.querySelectorAll("[data-g]").forEach((b)=>b.onclick=()=>{G=b.dataset.g;load()});
document.querySelectorAll("[data-done]").forEach((b)=>b.onclick=async()=>{if(!confirm("Mark every report in this group done?"))return;await call("groups/"+b.dataset.done,{method:"POST",body:JSON.stringify({status:"done"})});load()});
$("#list").innerHTML=j.reports.length?j.reports.map((r)=>'<div class="item" data-id="'+r.id+'"><div class="grow"><div class="row"><b>'+esc(r.id)+'</b><span class="pill '+(r.status==="new"?"new":"")+'">'+esc(r.status)+'</span><span class="pill">'+esc(r.kind)+'</span>'+(r.place?'<span class="pill">'+esc(PLACE[r.place]||r.place)+'</span>':"")+(r.pic?'<span class="pill">screenshot</span>':"")+'<span class="muted">v'+esc(r.version||"?")+" · "+when(r.at)+'</span></div>'+(r.summary?'<div class="sum">'+esc(r.summary)+'</div>':"")+'<div>'+esc(r.text)+'</div></div></div>').join(""):'<p class="muted">Nothing here.</p>';
document.querySelectorAll(".item").forEach((el)=>el.onclick=()=>open_(el.dataset.id));
const t=await call("tools");$("#tools").innerHTML="<tr><th>Tool</th><th>Asked</th><th>Courses</th><th>Last</th></tr>"+t.tools.map((x)=>"<tr><td>"+esc(x.name)+"</td><td>"+x.asks+"</td><td>"+x.courses+"</td><td>"+new Date(x.last).toLocaleDateString()+"</td></tr>").join("");
if(location.hash.length>1&&!$("#detail").innerHTML)open_(location.hash.slice(1))}catch(e){$("#app").hidden=true;$("#login").hidden=false;$("#err").textContent=T?e.message:""}}
function facts(r,d){const f=[];const yes=(v)=>v?'<span class="ok">yes</span>':'<span class="no">no</span>';
if(r.place||d?.where)f.push(["Where",esc(PLACE[r.place||d.where]||r.place||d.where)]);
if(d?.browser)f.push(["Browser",esc(d.browser)]);
const p=d?.canvasPage;if(p?.found){f.push(["Canvas page",esc(p.page)+' <span class="muted">'+esc(p.path||"")+"</span>"]);f.push(["Theme",esc(p.theme||"none")+(p.otherThemes?.length?' <span class="no">(also themed by '+esc(p.otherThemes.join(", "))+")</span>":"")]);
const miss=Object.entries(p.canvasParts||{}).filter(([,v])=>v===false).map(([k])=>k);f.push(["Canvas parts missing",miss.length?'<span class="no">'+esc(miss.join(", "))+"</span>":'<span class="ok">none</span>']);
f.push(["CampusPilot showing",esc(Object.entries(p.campusPilotShowing||{}).filter(([,v])=>v).map(([k])=>k).join(", ")||"nothing")])}
if(d?.withoutCampusPilot)f.push(["Without CampusPilot",d.withoutCampusPilot==="fixed"?'<span class="no">problem went away (CampusPilot caused it)</span>':d.withoutCampusPilot==="same"?'<span class="ok">problem stayed (likely Canvas)</span>':"not sure"]);
if(d?.errors)f.push(["Recent errors",d.errors.length?d.errors.slice(-5).map((e)=>"["+esc(e.where)+"] "+esc(e.msg)).join("<br>"):"none"]);
if(d?.recently?.length)f.push(["Last steps",esc(d.recently.slice(-5).join(" → "))]);
return f.length?'<dl class="facts">'+f.map(([a,b])=>"<dt>"+a+"</dt><dd>"+b+"</dd>").join("")+"</dl>":""}
async function open_(id){const r=await call("reports/"+id).catch(()=>null);if(!r)return;location.hash=id;let d=null;try{d=JSON.parse(r.details)}catch{}
$("#detail").innerHTML='<div class="card"><div class="row"><b class="grow">'+esc(r.id)+" · "+esc(r.kind)+" · v"+esc(r.version||"?")+" · "+when(r.at)+'</b><button class="soft" data-s="seen">Seen</button><button data-s="done">Done</button><button class="bad" data-del>Delete</button><button class="soft" data-x>Close</button></div>'+
(r.summary?'<p class="sum">'+esc(r.summary)+"</p>"+(r.cause?'<p class="muted">Likely cause: '+esc(r.cause)+(r.grp?' · group <button class="link" data-grp>'+esc(r.grp)+"</button>":"")+"</p>":""):'<p class="muted">Not summarized. <button class="link" data-re>Summarize now</button></p>')+
'<p style="white-space:pre-wrap">'+esc(r.text)+"</p>"+(r.email?'<p>Reply to: <a href="mailto:'+esc(r.email)+"?subject="+encodeURIComponent("Your CampusPilot report "+r.id)+'">'+esc(r.email)+"</a></p>":'<p class="muted">No reply address.</p>')+
facts(r,d)+(r.picture?'<img alt="Screenshot from the student" src="'+esc(r.picture)+'">':"")+(d?"<details><summary>All technical details</summary><pre>"+esc(JSON.stringify(d,null,2))+"</pre></details>":'<p class="muted">No technical details (the student turned them off).</p>')+
'<p><textarea id="note" rows="2" style="width:100%" placeholder="Your notes">'+esc(r.note||"")+'</textarea></p><div class="row"><button class="soft" id="saveNote">Save note</button>'+(r.summary?'<button class="link" data-re>Summarize again</button>':"")+"</div></div>";
if(r.status==="new")call("reports/"+id,{method:"POST",body:JSON.stringify({status:"seen"})}).catch(()=>{});
$("#detail").querySelectorAll("[data-s]").forEach((b)=>b.onclick=async()=>{await call("reports/"+id,{method:"POST",body:JSON.stringify({status:b.dataset.s})});load()});
$("#detail [data-del]").onclick=async()=>{if(!confirm("Delete report "+id+"?"))return;await call("reports/"+id,{method:"POST",body:JSON.stringify({delete:true})});$("#detail").innerHTML="";location.hash="";load()};
$("#detail [data-x]").onclick=()=>{$("#detail").innerHTML="";history.replaceState(null,"",location.pathname)};
$("#detail").querySelectorAll("[data-re]").forEach((b)=>b.onclick=async()=>{b.textContent="Summarizing…";const x=await call("reports/"+id,{method:"POST",body:JSON.stringify({retriage:true})}).catch((e)=>({triage:{error:e.message}}));if(x.triage?.error||!x.triage)alert("Couldn't summarize: "+(x.triage?.error||"Workers AI isn't turned on"));open_(id);load()});
const gb=$("#detail [data-grp]");if(gb)gb.onclick=()=>{G=r.grp;load()};
$("#saveNote").onclick=async()=>{await call("reports/"+id,{method:"POST",body:JSON.stringify({note:$("#note").value})})};window.scrollTo(0,0)}
$("#go").onclick=()=>{T=$("#tok").value.trim();localStorage.setItem("cpAdmin",T);load()};$("#tok").onkeydown=(e)=>{if(e.key==="Enter")$("#go").click()};
$("#out").onclick=()=>{localStorage.removeItem("cpAdmin");T="";location.reload()};$("#st").onchange=load;
if(T)load();else $("#login").hidden=false;
</script></body></html>`;
