// Developer log: a detailed, timestamped record of what curating, Google requests and lecture loading did, so a run
// can be sent back to the developer. On only in the developer build (the one whose manifest carries a "key"), or when
// the student turns it on in Settings › Advanced. Never records an API key, a token or lecture text: names, sizes,
// timings, errors (with where they happened), taps in the panel, and Google's own replies for rounds whose questions
// were mostly thrown away (generated practice, so a bad round can be read word for word).
//
// The background and the panel each keep their own list (so they can't overwrite each other); the download merges them.
// Lines kept per side (background, panel): the developer build keeps a lot; the store version keeps the last few
// thousand on this computer only, so a problem report can include what led up to it (when the student ticks that box).
const MAX_DEV = 15000, MAX_STORE = 3000;
const where = typeof document === "undefined" ? "bg" : "panel";
const KEY = `devLog_${where}`;
let buf = [], timer = null, on = null;

export const isDevBuild = () => !!chrome.runtime.getManifest().key;

async function enabledNow() {
  if (on !== null) return on;
  if (isDevBuild()) return (on = true);
  const { settings = {} } = await chrome.storage.local.get("settings").catch(() => ({}));
  return (on = settings.activityLog !== false); // Settings › Advanced › Keep an activity log (on unless turned off)
}
// The switch in Settings changes it without a restart
try {
  chrome.storage.onChanged.addListener((ch, area) => { if (area === "local" && ch.settings) on = null; });
} catch { /* not available here */ }

const SECRET = /AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z._-]+|(?<=[?&](?:key|access_token|token)=)[^&\s"]+|sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}/g;
const clean = (v) => {
  if (v == null) return v;
  if (typeof v === "string") return v.replace(SECRET, "[hidden]").slice(0, 600);
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (v instanceof Error) return { error: clean(v.message), kind: v.kind || v.name, stack: clean(String(v.stack || "").split("\n").slice(1, 6).map((x) => x.trim()).join(" | ")) };
  try { return JSON.parse(JSON.stringify(v, (k, x) => (/^(key|apiKey|token|text|body|contents|parts|data)$/i.test(k) && typeof x === "string" && x.length > 40 ? `[${x.length} chars]` : typeof x === "string" ? clean(x) : x))); }
  catch { return String(v).slice(0, 200); }
};

/** log("curator", "job started", { kind, key }) */
export function log(area, msg, data) {
  enabledNow().then((yes) => {
    if (!yes) return;
    buf.push({ t: Date.now(), w: where, a: area, m: clean(String(msg)), ...(data === undefined ? {} : { d: clean(data) }) });
    if (!timer) timer = setTimeout(flush, 1500);
  }).catch(() => {});
}
async function flush() {
  timer = null;
  if (!buf.length) return;
  const add = buf; buf = [];
  try {
    const cur = (await chrome.storage.local.get(KEY))[KEY] || [];
    await chrome.storage.local.set({ [KEY]: cur.concat(add).slice(-(isDevBuild() ? MAX_DEV : MAX_STORE)) });
  } catch { /* storage full or closing: drop it */ }
}
export const flushLog = flush;

// Google's full reply for a round whose questions were thrown away (or that couldn't be read at all), so a bad round
// can be looked at word for word. Generated practice only (never the lecture, the key or the prompt). The last 25.
export function keepReply(what, text, info = {}) {
  enabledNow().then(async (yes) => {
    if (!yes || !isDevBuild()) return; // whole replies: developer build only
    try {
      const { devLogReplies = [] } = await chrome.storage.local.get("devLogReplies");
      devLogReplies.push({ t: Date.now(), what, info: clean(info), text: String(text || "").replace(SECRET, "[hidden]").slice(0, 30000) });
      await chrome.storage.local.set({ devLogReplies: devLogReplies.slice(-25) });
    } catch { /* full */ }
  }).catch(() => {});
}

export async function clearLog() {
  buf = [];
  await chrome.storage.local.remove(["devLog_bg", "devLog_panel", "devLogReplies"]);
}

/** Everything in one text file: what's set up, the curating state right now, then the log, oldest first. */
export async function logText() {
  await flush();
  const st = await chrome.storage.local.get(null);
  const m = chrome.runtime.getManifest();
  const s = st.settings || {};
  const key = st.aiKey || {};
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
  const head = {
    version: m.version, devBuild: isDevBuild(), at: new Date().toString(), userAgent: navigator.userAgent,
    setup: {
      canvas: s.canvasUrl ? new URL(s.canvasUrl).host : null, aiProvider: s.aiProvider || null, termsAccepted: !!s.termsAccepted, curatePaused: !!s.curatePaused,
      key: key.key ? { source: key.source || null, careful: key.careful || null, quick: key.quick || null, small: key.small || null, modelsAt: key.modelsAt ? new Date(key.modelsAt).toString() : null,
        spentToday: Object.entries(key.spent || {}).filter(([, d]) => d === day).map(([mm]) => mm), dead: Object.keys(key.dead || {}) } : null,
    },
    curating: {
      jobs: (st.curateJobs || []).map((j) => ({ kind: j.kind, key: j.key, n: j.n ?? null, pri: j.pri, tries: j.tries || 0, notBefore: j.notBefore ? new Date(j.notBefore).toLocaleTimeString() : null, title: j.lecture?.title || null })),
      status: st.curateStatus || {}, wait: st.curateWait || {}, failed: st.curateFailed || {}, blocked: st.curateBlocked || null,
      timings: (st.curateTimings || []).slice(-40),
      // Google answers each lecture used today: kept (its job finished) or wasted (thrown away after a failure)
      usageToday: st.curateSpend?.day === day ? st.curateSpend.by : {},
      usageTotals: st.curateSpend?.day === day ? Object.values(st.curateSpend.by || {}).reduce((a, e) => ({ kept: a.kept + e.kept, wasted: a.wasted + e.wasted }), { kept: 0, wasted: 0 }) : null,
      batch: st.curateBatch || null, drafts: Object.keys(st.curateDrafts || {}), testMode: s.devTestMode === true,
    },
    lectureLists: Object.fromEntries(Object.entries(st.lectureLists || {}).map(([c, v]) => [c, { items: v.list?.length || 0, changed: v.at ? new Date(v.at).toString() : null, checked: st.lectureChecked?.[c] ? new Date(st.lectureChecked[c]).toString() : null }])),
    readyLectures: Object.entries(st.checklists || {}).filter(([, r]) => r && r.ready !== false).length,
    // the biggest saved things, and what this computer is allowed to reach
    storage: { totalKB: Math.round(JSON.stringify(st).length / 1024), biggestKB: Object.entries(st).map(([k, v]) => [k, Math.round(JSON.stringify(v).length / 1024)]).sort((a, b) => b[1] - a[1]).slice(0, 12) },
    permissions: await chrome.permissions.getAll().then((p) => ({ origins: p.origins, permissions: p.permissions })).catch(() => null),
    settings: Object.fromEntries(Object.entries(s).filter(([k, v]) => typeof v !== "object" && !/key|token|email|name|url/i.test(k))),
    sync: { signedIn: !!st.syncAccount, last: st.syncState ? { ...st.syncState, at: new Date(st.syncState.at).toString() } : null, deviceId: st.deviceId ? String(st.deviceId).slice(0, 6) : null },
    gradescope: { submitted: Object.keys(st.gsSubmitted || {}).length, lastSync: st.gsSyncedAt ? new Date(st.gsSyncedAt).toString() : null },
  };
  const lines = [...(st.devLog_bg || []), ...(st.devLog_panel || [])].sort((a, b) => a.t - b.t).map((e) => {
    const t = new Date(e.t);
    const hh = `${t.toLocaleTimeString([], { hour12: false })}.${String(t.getMilliseconds()).padStart(3, "0")}`;
    return `${hh} ${e.w === "bg" ? "BG   " : "PANEL"} [${e.a}] ${e.m}${e.d !== undefined ? " " + JSON.stringify(e.d) : ""}`;
  });
  const replies = (st.devLogReplies || []).map((r) => `--- ${new Date(r.t).toLocaleTimeString([], { hour12: false })} ${r.what} ${JSON.stringify(r.info)}\n${r.text}`);
  return `CampusPilot developer log\n${"=".repeat(60)}\n${JSON.stringify(clean(head), null, 2)}\n\n${"=".repeat(60)}\n${lines.join("\n") || "(nothing logged yet)"}\n`
    + (replies.length ? `\n${"=".repeat(60)}\nGoogle's replies that were thrown away (last ${replies.length})\n${"=".repeat(60)}\n${replies.join("\n\n")}\n` : "");
}

/** The newest log lines for a problem report, within `budget` characters: the school's Canvas address and anything
 *  that looks like an email address are replaced, and each line is kept short. Oldest lines are left out first. */
export async function reportLog(budget = 50000) {
  await flush();
  const st = await chrome.storage.local.get(["devLog_bg", "devLog_panel", "settings"]);
  let host = ""; try { host = new URL(st.settings?.canvasUrl || "").host; } catch { /* none */ }
  const tidy = (x) => {
    let out = String(x).replace(/[^\s@"]{1,64}@[^\s@"]{1,190}\.[A-Za-z]{2,}/g, "[email]");
    if (host) out = out.split(host).join("[canvas]");
    return out.length > 400 ? `${out.slice(0, 400)}…` : out;
  };
  const all = [...(st.devLog_bg || []), ...(st.devLog_panel || [])].sort((a, b) => a.t - b.t);
  const lines = [];
  let used = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const e = all[i], t = new Date(e.t);
    const line = tidy(`${t.toLocaleTimeString([], { hour12: false })} ${e.w === "bg" ? "BG" : "PANEL"} [${e.a}] ${e.m}${e.d !== undefined ? " " + JSON.stringify(e.d) : ""}`);
    if (used + line.length + 4 > budget) break;
    lines.push(line); used += line.length + 4;
  }
  return lines.reverse();
}
