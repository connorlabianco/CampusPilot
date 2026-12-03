// "Sign in with Google" → everything syncs between computers through ONE file in a private app folder
// in the student's own Google Drive (Drive's appDataFolder: only CampusPilot can see it; it never shows in their Drive).
// Permission used: drive.appdata only (non-sensitive). No CampusPilot server is involved.
import { allQuestions, putQuestions, allQuizzes, putQuizzes, allSessions, putSessions, deleteQuestions, deleteQuiz, PRACTICE_KEYS } from "./quiz.js";
// Loaded up front: this file runs in the background service worker, where Chrome doesn't allow import() on demand.
import * as fc from "./filecache.js";
import { log as devlog } from "./devlog.js";

export const SYNC_SCOPES = ["https://www.googleapis.com/auth/drive.appdata"];
const FILE = "studypilot-sync.json";
const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
// Settings that stay on this computer only (secrets and per-device choices).
const LOCAL_ONLY = new Set(["canvasToken", "settingsUpdatedAt"]);
const TOMB_DAYS = 60;

export const oauthReady = () => !chrome.runtime.getManifest().oauth2?.client_id?.startsWith("YOUR_");

// Turns Chrome's sign-in errors into something a student (or the developer) can act on.
export function signInError(e) {
  const m = String(e?.message || e || "");
  const id = chrome.runtime.id;
  if (/not supported/i.test(m)) return "This browser doesn't support Chrome sign-in. Use Google Chrome to sync.";
  if (/bad client id|invalid_client|client id|OAuth2 request failed|redirect_uri/i.test(m))
    return `Google doesn't recognize this copy of CampusPilot (ID ${id}). Sign-in only works in a copy whose ID matches the one registered with Google. (${m})`;
  if (/did not approve|cancel|closed/i.test(m))
    return `Google sign-in didn't finish. If Google showed "Access blocked" or "app not verified", the app is still in testing: add your Google account as a test user, or publish the app (Google Cloud › Audience). (${m})`;
  if (/not signed in|sign in to chrome|turned off|disabled/i.test(m)) return `Sign in to Chrome itself first (the profile button, top right), then try again. (${m})`;
  return `Google sign-in failed: ${m}`;
}

// Google's own reason for a refused request, in words the student (or the developer) can act on.
export async function googleError(res, api) {
  let reason = "", msg = "";
  try { const j = await res.clone().json(); reason = j?.error?.errors?.[0]?.reason || j?.error?.status || ""; msg = j?.error?.message || ""; } catch {}
  if (/accessNotConfigured|SERVICE_DISABLED|has not been used|is disabled/i.test(reason + " " + msg))
    return `The ${api} API isn't turned on for CampusPilot's Google project yet. (Developer: enable "${api} API" in Google Cloud › APIs & Services › Library, wait a minute, then try again.)`;
  if (/insufficient|scope/i.test(reason + " " + msg))
    return `Google didn't grant CampusPilot the ${api} permission. Sign out and sign in again, and leave the ${api} box ticked on Google's screen.`;
  if (/rateLimit|userRateLimit|quota/i.test(reason)) return `Google is limiting requests right now. Try again in a few minutes.`;
  return `${api} error ${res.status}${msg ? `: ${msg}` : ""}`;
}

export async function token(interactive) {
  if (!oauthReady()) throw new Error("Google sign-in isn't set up in this copy of CampusPilot yet (see the setup guide).");
  let r;
  try { r = await chrome.identity.getAuthToken({ interactive, scopes: SYNC_SCOPES }); }
  catch (e) {
    if (!interactive) throw new Error("Not signed in.");
    throw new Error(signInError(e));
  }
  const t = typeof r === "string" ? r : r?.token;
  if (!t) throw new Error("Google sign-in was cancelled.");
  return t;
}

async function gfetch(url, opts = {}, retry = true) {
  const t = await token(false);
  const res = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${t}`, ...(opts.headers || {}) } });
  if (res.status === 401 && retry) { await chrome.identity.removeCachedAuthToken({ token: t }); return gfetch(url, opts, false); }
  if (!res.ok) throw new Error(await googleError(res, "Google Drive"));
  return res;
}

export async function signIn() {
  await token(true);
  const about = await (await gfetch(`${DRIVE}/about?fields=user(emailAddress,displayName)`)).json().catch(() => ({}));
  const account = { email: about.user?.emailAddress || "", name: about.user?.displayName || "", since: Date.now() };
  await chrome.storage.local.set({ syncAccount: account });
  return account;
}

export async function signOut() {
  try {
    const t = await token(false);
    // Keep Google Calendar working if it's on (revoking would end that too).
    const { gcalEmail, gcalOff } = await chrome.storage.local.get(["gcalEmail", "gcalOff"]);
    if (!gcalEmail || gcalOff) await fetch(`https://oauth2.googleapis.com/revoke?token=${t}`, { method: "POST" }).catch(() => {});
    await chrome.identity.removeCachedAuthToken({ token: t });
  } catch { /* not signed in */ }
  await chrome.storage.local.remove(["syncAccount", "syncState"]);
}

async function findFile() {
  const q = encodeURIComponent(`name='${FILE}'`);
  const r = await (await gfetch(`${DRIVE}/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)&pageSize=5`)).json();
  return r.files?.[0] || null;
}
async function download(id) { return (await gfetch(`${DRIVE}/files/${id}?alt=media`)).json().catch(() => null); }
async function upload(id, data) {
  const body = JSON.stringify(data);
  if (id) return (await gfetch(`${UPLOAD}/files/${id}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body })).json();
  const boundary = "sp" + Math.random().toString(36).slice(2);
  const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: FILE, parents: ["appDataFolder"] })}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
  return (await gfetch(`${UPLOAD}/files?uploadType=multipart`, { method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body: multipart })).json();
}

// ---------- lecture files (PDFs, slides, documents; never videos or audio) ----------
// Each saved lecture file also goes into the same private app folder, so a second computer (or this one after its
// copies are cleared) gets it back even when Canvas won't hand it over. Files are named by a hash of their Canvas key.
export const DRIVE_FILE_MAX = 100e6, DRIVE_TOTAL_MAX = 2e9;
const PREFIX = "cpfile-";
export async function driveName(key) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return PREFIX + [...new Uint8Array(d)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** Files backed up: Map(name → { id, size }) */
export async function driveFiles() {
  const out = new Map();
  let page = "";
  do {
    const q = encodeURIComponent(`name contains '${PREFIX}'`);
    const r = await (await gfetch(`${DRIVE}/files?spaces=appDataFolder&q=${q}&fields=nextPageToken,files(id,name,size)&pageSize=1000${page ? `&pageToken=${page}` : ""}`)).json();
    for (const f of r.files || []) out.set(f.name, { id: f.id, size: Number(f.size || 0) });
    page = r.nextPageToken || "";
  } while (page);
  return out;
}
async function uploadBlob(name, blob, { type, title }) {
  const start = await gfetch(`${UPLOAD}/files?uploadType=resumable`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": type || "application/octet-stream", "X-Upload-Content-Length": String(blob.size) },
    body: JSON.stringify({ name, parents: ["appDataFolder"], description: String(title || "").slice(0, 200), mimeType: type || "application/octet-stream" }),
  });
  const where = start.headers.get("Location");
  if (!where) throw new Error("Google Drive didn't accept the upload");
  const t = await token(false);
  const res = await fetch(where, { method: "PUT", headers: { Authorization: `Bearer ${t}`, "Content-Type": type || "application/octet-stream" }, body: blob });
  if (!res.ok) throw new Error(await googleError(res, "Google Drive"));
}
/** Uploads saved lecture files Drive doesn't have yet (a few per run). */
export async function backupFiles({ max = 15 } = {}) {
  const { syncAccount } = await chrome.storage.local.get("syncAccount");
  if (!syncAccount) return { skipped: "signed out" };
  const have = await driveFiles();
  let total = [...have.values()].reduce((a, f) => a + f.size, 0), sent = 0;
  for (const m of (await fc.fileList()).sort((a, b) => b.used - a.used)) {
    if (!fc.keepable(m.name, m.type) || !m.size || m.size > DRIVE_FILE_MAX) continue;
    const name = await driveName(m.key);
    if (have.has(name)) continue;
    if (total + m.size > DRIVE_TOTAL_MAX) break;
    if (sent >= max) return { sent, more: true };
    const blob = await fc.getFile(m.key);
    if (!blob) continue;
    await uploadBlob(name, blob, { type: m.type, title: m.name });
    total += m.size; sent++;
  }
  return { sent, more: false };
}
/** A lecture file from Drive (saved on this computer again), or null. */
export async function restoreFile(f) {
  const { syncAccount } = await chrome.storage.local.get("syncAccount");
  if (!syncAccount) return null;
  const key = fc.fileKey(f);
  if (!key) return null;
  const q = encodeURIComponent(`name='${await driveName(key)}'`);
  const hit = (await (await gfetch(`${DRIVE}/files?spaces=appDataFolder&q=${q}&fields=files(id,mimeType)&pageSize=1`)).json()).files?.[0];
  if (!hit) { devlog("files", `no Drive copy of ${f.name || key}`); return null; }
  const t0 = Date.now();
  const blob = await (await gfetch(`${DRIVE}/files/${hit.id}?alt=media`)).blob();
  devlog("files", `got ${f.name || key} from Drive`, { kb: Math.round(blob.size / 1024), ms: Date.now() - t0 });
  await fc.putFile(f, blob, { name: f.name, type: f.type || hit.mimeType || blob.type }).catch(() => {});
  return blob;
}
/** Removes every backed-up lecture file from Drive. */
export async function clearDriveFiles() {
  for (const { id } of (await driveFiles()).values()) await gfetch(`${DRIVE}/files/${id}`, { method: "DELETE" }).catch(() => {});
}

// ---------- usage across computers ----------
const googleDayNow = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
async function deviceId() {
  const { deviceId: id } = await chrome.storage.local.get("deviceId");
  if (id) return id;
  const made = crypto.randomUUID();
  await chrome.storage.local.set({ deviceId: made });
  return made;
}
/** { device: { day, n: { model: count }, spent: [models used up today], at } } with this computer's entry fresh. */
async function usageMap(st) {
  const day = googleDayNow(), me = await deviceId();
  const map = { ...(st.usageDevices || {}) };
  const u = st.aiKey?.usage?.day === day ? st.aiKey.usage.n : {};
  map[me] = { day, n: { ...u }, spent: Object.entries(st.aiKey?.spent || {}).filter(([, d]) => d === day).map(([m]) => m), at: Date.now() };
  return map;
}
function mergeUsage(a = {}, b = {}) {
  const out = {}, cutoff = Date.now() - 3 * 864e5;
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[id], y = b[id], v = !x ? y : !y ? x : (y.at || 0) > (x.at || 0) ? y : x;
    if (v && (v.at || 0) > cutoff) out[id] = v;
  }
  return out;
}
/** The other computers' usage today, added up: { day, n, spent } (lib/gemini.js adds it to this computer's). */
export async function otherUsage(map) {
  const day = googleDayNow(), me = await deviceId();
  const n = {}, spent = new Set();
  for (const [id, v] of Object.entries(map || {})) {
    if (id === me || v.day !== day) continue;
    for (const [m, c] of Object.entries(v.n || {})) n[m] = (n[m] || 0) + c;
    (v.spent || []).forEach((m) => spent.add(m));
  }
  return { day, n, spent: [...spent] };
}

// ---------- gather / merge / apply ----------
export async function gatherLocal() {
  const st = await chrome.storage.local.get(["settings", "ledger", "gl", "examEdits", "seenGrades", "seenLectures", "syncTombstones", "lectureTopics", "studyLog", "checklists", "itemStats", "week", ...PLAN_KEYS, "syncStamps", "aiKey", "aiKeyRemoved", "practiceClearedAt", "usageDevices", ...MORE_KEYS, ...FOUND_KEYS]);
  const settings = Object.fromEntries(Object.entries(st.settings || {}).filter(([k]) => !LOCAL_ONLY.has(k)));
  return {
    v: 1,
    // Today's usage of the free key, per computer (the key and its daily allowance are shared, so each computer's
    // count is kept apart and the others' are added up: nothing gets counted twice).
    usage: await usageMap(st),
    more: Object.fromEntries(MORE_KEYS.map((k) => [k, st[k] ?? null])),
    // The student's own free Gemini key (made in their Google account), so signing in on another computer sets up
    // the AI by itself. Only the key and where it came from; usage counts stay on each computer.
    aiKey: st.aiKey?.key ? { key: st.aiKey.key, source: st.aiKey.source || "google", project: st.aiKey.project || null, at: st.aiKey.at || 0 }
      : st.aiKeyRemoved ? { removed: st.aiKeyRemoved } : null,
    settings: { data: settings, at: st.settings?.settingsUpdatedAt || 0 },
    ledger: st.ledger || {},
    gl: st.gl || [],
    examEdits: st.examEdits || {},
    seenGrades: st.seenGrades || [],
    seenLectures: st.seenLectures || [],
    lectureTopics: st.lectureTopics || {},
    checklists: st.checklists || {},
    itemStats: st.itemStats || {},
    practiceClearedAt: st.practiceClearedAt || 0,
    found: foundOf(st),
    week: st.week || null,
    // Study plan and the AI list (the plan and its day carry their own time; the rest are stamped when they change)
    plan: Object.fromEntries(PLAN_KEYS.map((k) => [k, st[k] ?? null])),
    stamps: st.syncStamps || {},
    studyLog: st.studyLog || [],
    questions: Object.fromEntries((await allQuestions()).map((q) => [q.id, q])),
    quizzes: Object.fromEntries((await allQuizzes()).map((z) => [z.id, z])),
    sessions: (await allSessions()).map(({ id, ...x }) => x),
    tombstones: st.syncTombstones || { q: {}, z: {} },
  };
}

// ---------- what CampusPilot found on Gradescope and JupyterHub ----------
// Kept in Drive too, so a reinstall (or another computer) doesn't start from nothing: which Gradescope assignments are
// turned in (and the name pairings already made, so the AI isn't asked again), and the notebooks listed on each hub
// with the address of the student's own server. Chrome's site permissions can't travel; reading those sites again
// only needs Allow once, and everything already found shows in the meantime.
// lectureLists: each course's lecture list, so the Lectures tab shows at once on any computer, even before Canvas answers.
export const FOUND_KEYS = ["gsSubmitted", "gsPairAsked", "jupyterScans", "jupyterState", "myUploads", "lectureLists"];
const SCAN_MAX = 4000;
function foundOf(st) {
  const scans = {};
  for (const [hub, v] of Object.entries(st.jupyterScans || {})) scans[hub] = { at: v.at || 0, files: (v.files || []).slice(0, SCAN_MAX) };
  const servers = {};
  // only where the server is, never whether it was running (that's checked again when it's used)
  for (const [hub, v] of Object.entries(st.jupyterState || {})) if (v?.serverBase) servers[hub] = { serverBase: v.serverBase, name: v.name || null, singleServer: !!v.singleServer, checked_at: v.checked_at || 0 };
  return { gsSubmitted: st.gsSubmitted || {}, gsPairAsked: st.gsPairAsked || {}, jupyterScans: scans, jupyterState: servers, myUploads: st.myUploads || {}, lectureLists: st.lectureLists || {} };
}
const newest = (a = {}, b = {}, at = (v) => v?.at || 0) => {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const x = a[k], y = b[k]; out[k] = !x ? y : !y ? x : (at(y) > at(x) ? y : x); }
  return out;
};
export function mergeFound(a = {}, b = {}) {
  const asked = {};
  for (const k of new Set([...Object.keys(a.gsPairAsked || {}), ...Object.keys(b.gsPairAsked || {})])) asked[k] = [...new Set([...(a.gsPairAsked?.[k] || []), ...(b.gsPairAsked?.[k] || [])])].slice(-400);
  return {
    gsSubmitted: newest(a.gsSubmitted, b.gsSubmitted),
    gsPairAsked: asked,
    jupyterScans: newest(a.jupyterScans, b.jupyterScans),
    jupyterState: newest(a.jupyterState, b.jupyterState, (v) => v?.checked_at || 0),
    // files added to courses by hand: each course's list as a whole, newest wins (so a removal sticks)
    myUploads: newest(a.myUploads, b.myUploads),
    // each course's list as a whole, the one Canvas last changed wins
    lectureLists: newest(a.lectureLists, b.lectureLists),
  };
}

// ---------- study plan, Study schedule ----------
export const PLAN_KEYS = ["plan", "planSelection", "planSizes", "planDone", "planDay", "planEdits", "aiQueueSkip"];
// More of the student's own data, each kept whole: practice exam scores and setup, the shape of each course's exams,
// exam dates found, how course items were sorted (so a new computer doesn't ask the AI again), and a few preferences.
// Lists and per-course maps are combined from both computers; anything else, the newer copy wins.
export const MORE_KEYS = ["examResults", "examSetup", "examShapes", "exams", "aiKinds", "aiKindsAsked", "soundMuted", "timerHidden"];
export const STAMPED = ["planSelection", "planSizes", "planDone", "planEdits", "aiQueueSkip", ...MORE_KEYS];
export function mergeMore(a = {}, b = {}, sa = {}, sb = {}) {
  const out = {};
  for (const k of MORE_KEYS) {
    const x = a?.[k], y = b?.[k];
    if (x == null || y == null) { out[k] = x ?? y ?? null; continue; }
    const bNewer = (sb[k] || 0) > (sa[k] || 0);
    const [older, newerV] = bNewer ? [x, y] : [y, x];
    if (Array.isArray(x) && Array.isArray(y)) out[k] = [...new Set([...older, ...newerV].map((v) => JSON.stringify(v)))].map((v) => JSON.parse(v)).slice(-2000);
    else if (x && typeof x === "object" && y && typeof y === "object") {
      // per course: lists of results are combined (each attempt once), other entries the newer copy
      const m = { ...older };
      for (const [id, v] of Object.entries(newerV)) {
        const o = m[id];
        m[id] = Array.isArray(o) && Array.isArray(v) ? [...new Map([...o, ...v].map((r) => [r?.at ?? JSON.stringify(r), r])).values()].sort((p, q) => (p?.at || 0) - (q?.at || 0)).slice(-60) : v;
      }
      out[k] = m;
    } else out[k] = newerV;
  }
  return out;
}
// Set while a sync writes, so its own writes aren't stamped as new local changes.
let applyingUntil = 0;
export const isApplying = () => Date.now() < applyingUntil;

/** Pure: My week from two computers. Class times newest per course; study time and picks from the newer copy. */
export function mergeWeek(a, b) {
  if (!a || !b) return a || b || null;
  const base = (b.at || 0) > (a.at || 0) ? b : a;
  const classes = {};
  for (const id of new Set([...Object.keys(a.classes || {}), ...Object.keys(b.classes || {})])) {
    const x = a.classes?.[id], y = b.classes?.[id];
    classes[id] = !x ? y : !y ? x : ((y.at || 0) > (x.at || 0) ? y : x);
  }
  return { ...base, classes };
}
/** Pure: plan pieces from two computers. */
export function mergePlan(a = {}, b = {}, sa = {}, sb = {}) {
  const out = {};
  const by = (k, at) => ((at(b) || 0) > (at(a) || 0) ? b[k] : a[k] ?? b[k] ?? null);
  out.plan = by("plan", (x) => x?.plan?.at);
  out.planDay = by("planDay", (x) => x?.planDay?.at);
  out.planSelection = (sb.planSelection || 0) > (sa.planSelection || 0) ? b.planSelection ?? null : a.planSelection ?? b.planSelection ?? null;
  // the student's own times for plan tasks: the newer copy
  out.planEdits = (sb.planEdits || 0) > (sa.planEdits || 0) ? b.planEdits ?? null : a.planEdits ?? b.planEdits ?? null;
  // estimates: newest per assignment; time done: the larger count per piece of work; skipped lectures: both
  out.planSizes = { ...(a.planSizes || {}) };
  for (const [ref, v] of Object.entries(b.planSizes || {})) if (!out.planSizes[ref] || (v.at || 0) > (out.planSizes[ref].at || 0)) out.planSizes[ref] = v;
  const samePlan = (a.plan?.at || 0) === (b.plan?.at || 0);
  out.planDone = samePlan ? { ...(a.planDone || {}) } : { ...((by("plan", (x) => x?.plan?.at) === b.plan ? b.planDone : a.planDone) || {}) };
  if (samePlan) for (const [ref, m] of Object.entries(b.planDone || {})) out.planDone[ref] = Math.max(out.planDone[ref] || 0, m);
  out.aiQueueSkip = [...new Set([...(a.aiQueueSkip || []), ...(b.aiQueueSkip || [])])].slice(-500);
  const stamps = { ...sa };
  for (const [k, v] of Object.entries(sb)) stamps[k] = Math.max(stamps[k] || 0, v);
  return { plan: out, stamps };
}

const t = (x) => x?.updatedAt || x?.last || x?.createdAt || 0;
const newer = (a, b) => (!a ? b : !b ? a : t(b) > t(a) ? b : a);

/** Pure: combines two copies. Newer item wins per question/quiz/course; lists are unioned; deletions win over older copies. */
export function merge(a, b) {
  if (!b) return a;
  if (!a) return b;
  const now = Date.now(), cutoff = now - TOMB_DAYS * 864e5;
  const tomb = { q: {}, z: {} };
  for (const k of ["q", "z"]) for (const src of [a.tombstones?.[k], b.tombstones?.[k]]) for (const [id, at] of Object.entries(src || {})) if (at > cutoff) tomb[k][id] = Math.max(tomb[k][id] || 0, at);
  const byId = (x, y, kind, combine = newer) => {
    const out = {};
    for (const id of new Set([...Object.keys(x || {}), ...Object.keys(y || {})])) {
      const v = combine(x?.[id], y?.[id]);
      if (tomb[kind]?.[id] && tomb[kind][id] >= t(v)) continue;
      out[id] = v;
    }
    return out;
  };
  const quizCombine = (p, q) => {
    if (!p || !q) return p || q;
    const base = newer(p, q);
    const seen = new Set();
    const attempts = [...(p.attempts || []), ...(q.attempts || [])].filter((x) => !seen.has(x.at) && seen.add(x.at)).sort((m, n) => m.at - n.at).slice(-30);
    return { ...base, attempts };
  };
  const ledger = {};
  for (const id of new Set([...Object.keys(a.ledger || {}), ...Object.keys(b.ledger || {})])) {
    const x = a.ledger?.[id], y = b.ledger?.[id];
    // A calculator the student edited always beats one only rebuilt from Canvas (a new computer builds a fresh one
    // before its first sync, and that mustn't wipe the edits); between two edited ones, the later edit wins.
    ledger[id] = !x ? y : !y ? x : !!x.edited !== !!y.edited ? (x.edited ? x : y) : x.edited ? (y.edited > x.edited ? y : x) : ((y.at || 0) > (x.at || 0) ? y : x);
  }
  const examEdits = {};
  for (const id of new Set([...Object.keys(a.examEdits || {}), ...Object.keys(b.examEdits || {})])) {
    const x = a.examEdits?.[id], y = b.examEdits?.[id];
    examEdits[id] = !x ? y : !y ? x : ((y.at || 0) > (x.at || 0) ? y : x);
  }
  const lectureTopics = {};
  for (const id of new Set([...Object.keys(a.lectureTopics || {}), ...Object.keys(b.lectureTopics || {})])) {
    const x = a.lectureTopics?.[id], y = b.lectureTopics?.[id];
    lectureTopics[id] = !x ? y : !y ? x : ((y.at || 0) > (x.at || 0) ? y : x);
  }
  // Practice cleared (Settings › Clear data) on either computer: nothing practice-related from before then comes back.
  const cleared = Math.max(a.practiceClearedAt || 0, b.practiceClearedAt || 0);
  // Checklists: newest per lecture. Item history: every answer from both computers, in order.
  const checklists = {};
  for (const id of new Set([...Object.keys(a.checklists || {}), ...Object.keys(b.checklists || {})])) {
    const x = a.checklists?.[id], y = b.checklists?.[id];
    const v = !x ? y : !y ? x : ((y.at || 0) > (x.at || 0) ? y : x);
    if ((v?.at || 0) > cleared) checklists[id] = v;
  }
  const itemStats = {};
  for (const lk of new Set([...Object.keys(a.itemStats || {}), ...Object.keys(b.itemStats || {})])) {
    const A = a.itemStats?.[lk] || {}, B = b.itemStats?.[lk] || {};
    itemStats[lk] = {};
    for (const it of new Set([...Object.keys(A), ...Object.keys(B)])) {
      const seen = new Map([...(A[it] || []), ...(B[it] || [])].filter((r) => (r.at || 0) > cleared).map((r) => [`${r.at}|${r.qid}`, r]));
      if (seen.size) itemStats[lk][it] = [...seen.values()].sort((m, n) => m.at - n.at).slice(-12);
    }
    if (!Object.keys(itemStats[lk]).length) delete itemStats[lk];
  }
  const studyLog = [...new Map([...(a.studyLog || []), ...(b.studyLog || [])].map((r) => [r.id, r])).values()].sort((m, n) => m.at - n.at).slice(-3000);
  const sessKey = (s) => `${s.at}|${s.title}`;
  const sessions = [...new Map([...(a.sessions || []), ...(b.sessions || [])].filter((s) => (s.at || 0) > cleared).map((s) => [sessKey(s), s])).values()].sort((m, n) => m.at - n.at).slice(-500);
  const gl = [...new Map([...(a.gl || []), ...(b.gl || [])].map((r) => [r.id, r])).values()];
  return {
    v: 1, updatedAt: now,
    // the newer of the two: a key, or "removed" (whichever happened last)
    aiKey: !a.aiKey ? b.aiKey || null : !b.aiKey ? a.aiKey : ((b.aiKey.at || b.aiKey.removed || 0) > (a.aiKey.at || a.aiKey.removed || 0) ? b.aiKey : a.aiKey),
    settings: (b.settings?.at || 0) > (a.settings?.at || 0) ? b.settings : a.settings,
    usage: mergeUsage(a.usage, b.usage),
    more: mergeMore(a.more, b.more, a.stamps, b.stamps),
    ledger, examEdits, gl, sessions, lectureTopics, studyLog, checklists, itemStats, practiceClearedAt: cleared, found: mergeFound(a.found, b.found),
    week: mergeWeek(a.week, b.week),
    ...mergePlan(a.plan, b.plan, a.stamps, b.stamps),
    seenLectures: [...new Set([...(a.seenLectures || []), ...(b.seenLectures || [])])].slice(-5000),
    seenGrades: [...new Set([...(a.seenGrades || []), ...(b.seenGrades || [])])].slice(-2000),
    questions: byId(a.questions, b.questions, "q"),
    quizzes: byId(a.quizzes, b.quizzes, "z", quizCombine),
    tombstones: tomb,
  };
}

export async function applyLocal(local, merged) {
  // Questions and quizzes: write what changed, remove what was deleted elsewhere.
  const qChanged = Object.values(merged.questions).filter((q) => t(q) !== t(local.questions[q.id]));
  if (qChanged.length) await putQuestions(qChanged, { touch: false });
  const qGone = Object.keys(local.questions).filter((id) => !merged.questions[id]);
  if (qGone.length) await deleteQuestions(qGone);
  const zChanged = Object.values(merged.quizzes).filter((z) => t(z) !== t(local.quizzes[z.id]) || (z.attempts || []).length !== (local.quizzes[z.id]?.attempts || []).length);
  if (zChanged.length) await putQuizzes(zChanged);
  for (const id of Object.keys(local.quizzes).filter((id) => !merged.quizzes[id])) await deleteQuiz(id);
  const have = new Set(local.sessions.map((s) => `${s.at}|${s.title}`));
  const addS = merged.sessions.filter((s) => !have.has(`${s.at}|${s.title}`));
  if (addS.length) await putSessions(addS);

  const { settings: cur = {} } = await chrome.storage.local.get("settings");
  const patch = {
    ledger: merged.ledger, gl: merged.gl, examEdits: merged.examEdits, seenGrades: merged.seenGrades, syncTombstones: merged.tombstones,
    seenLectures: merged.seenLectures, lectureTopics: merged.lectureTopics || {}, studyLog: merged.studyLog || [], checklists: merged.checklists || {}, itemStats: merged.itemStats || {},
  };
  if (merged.practiceClearedAt > (local.practiceClearedAt || 0)) {
    // cleared on the other computer: clear the rest here too (questions went with their tombstones above)
    patch.practiceClearedAt = merged.practiceClearedAt;
    await chrome.storage.local.remove(PRACTICE_KEYS.filter((k) => k !== "checklists" && k !== "itemStats"));
  }
  if (merged.week) patch.week = merged.week;
  if (merged.usage) { patch.usageDevices = merged.usage; patch.usageOthers = await otherUsage(merged.usage); }
  for (const k of MORE_KEYS) if (merged.more?.[k] != null) patch[k] = merged.more[k];
  if (merged.found) {
    // Found on Gradescope / JupyterHub. A hub's server here, if it was checked more recently, keeps its running state.
    const { jupyterState: js = {} } = await chrome.storage.local.get("jupyterState");
    const servers = { ...merged.found.jupyterState };
    for (const [hub, v] of Object.entries(js)) if ((v?.checked_at || 0) >= (servers[hub]?.checked_at || 0)) servers[hub] = v;
    Object.assign(patch, { gsSubmitted: merged.found.gsSubmitted, gsPairAsked: merged.found.gsPairAsked, jupyterScans: merged.found.jupyterScans, jupyterState: servers, myUploads: merged.found.myUploads || {}, lectureLists: merged.found.lectureLists || {} });
  }
  // No key on this computer yet: use the one from the student's other computer (models are picked on first use).
  if (merged.aiKey?.key && !local.aiKey?.key) patch.aiKey = { ...merged.aiKey, at: Date.now() };
  else if (merged.aiKey?.removed && local.aiKey?.key) await chrome.storage.local.remove(["aiKey", "geminiFiles"]);
  for (const k of PLAN_KEYS) if (merged.plan?.[k] != null) patch[k] = merged.plan[k];
  if (merged.stamps) patch.syncStamps = merged.stamps;
  applyingUntil = Date.now() + 3000;
  if ((merged.settings?.at || 0) > (cur.settingsUpdatedAt || 0)) {
    const keep = Object.fromEntries(Object.entries(cur).filter(([k]) => LOCAL_ONLY.has(k)));
    patch.settings = { ...cur, ...merged.settings.data, ...keep, settingsUpdatedAt: merged.settings.at };
  }
  await chrome.storage.local.set(patch);
}

let running = null;
export function syncNow() {
  if (running) return running;
  running = (async () => {
    const { syncAccount } = await chrome.storage.local.get("syncAccount");
    if (!syncAccount) return { skipped: "signed out" };
    const t0 = Date.now();
    try {
    const local = await gatherLocal();
    const file = await findFile();
    const remote = file ? await download(file.id) : null;
    const merged = merge(local, remote);
    await applyLocal(local, merged);
    await upload(file?.id || null, merged);
    const stats = { at: Date.now(), questions: Object.keys(merged.questions).length, quizzes: Object.keys(merged.quizzes).length };
    devlog("sync", "synced", { ms: Date.now() - t0, hadRemote: !!remote, localKB: Math.round(JSON.stringify(local).length / 1024), mergedKB: Math.round(JSON.stringify(merged).length / 1024), questions: stats.questions, quizzes: stats.quizzes });
    await chrome.storage.local.set({ syncState: stats });
    return stats;
    } catch (e) { devlog("sync", "sync failed", e); throw e; }
  })().finally(() => { running = null; });
  return running;
}
