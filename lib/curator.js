// Curating: every core lecture's practice is made in the background, with the panel open or closed, as soon as
// the student's free Google key is set up. Runs in the service worker (background.js wires it up).
//
// Order: sort first (cheap requests only: which items are real core lectures), then every lecture newest first,
// across all courses. A lecture the student opens jumps to the front.
//
// Three kinds of request, each with its own daily allowance (lib/gemini.js):
//   careful (scarce)  one checklist per lecture (full Flash models only), and exam-style worked problems
//   quick             each part's questions (all parts at once), filling in slides the checklist missed
//   small             checking every answer key against the slides, sorting items
// One kind never fills in for another: when one is used up for the day, only its work waits.
//
// Nothing reaches the student until it's checked: a lecture's checklist must cover its slides, and each round's
// questions are only stored after their answer keys pass a separate check (CampusPilot also works numbers out itself,
// see lib/qtypes.js › checkedAnswer).
import { generate, getKey, setKey, checkKey, fileParts, carefulLeft, googleDay, GeminiError, ownOther } from "./gemini.js";
import { checklistPrompt, checklistFixPrompt, parseChecklist, mergeChecklist, checkCoverage, makeParts, allItems, condense, clampSlides, partPrompt, workPrompt, partHasProcedure, itemLevel } from "./checklist.js";
import { QUESTION_FORMAT, parseQuestions, normalize, toRecordsV2, recipeProblem, lastReject } from "./qtypes.js";
import { allQuestions, addQuestions, deleteQuestions } from "./quiz.js";
import { instantiate, fill } from "./formula.js";
import { lectureKind, lectureTier, autoReady, STUDY_TYPES } from "./lecturekind.js";
import { triageCourse } from "./triage.js";
import { sizesPrompt, parseSizes } from "./planner.js";
import { log, keepReply } from "./devlog.js";
import { testMode, fakeReply } from "./devfake.js";

const JOBS = "curateJobs", STATUS = "curateStatus", TIMES = "curateTimings", WAIT = "curateWait", FAILED = "curateFailed", BLOCKED = "curateBlocked";
const SLOTS = { careful: 3, quick: 3, small: 2 }; // requests running at once per kind (each model has its own per-minute limit)
// When Google says "slow down" (a per-minute limit), that kind runs fewer at once for a few minutes.
const slowed = {}; // pool → { cap, until }
const cap = (pool) => (slowed[pool]?.until > Date.now() ? slowed[pool].cap : SLOTS[pool]);
const MATERIAL_MS = 4 * 60e3; // reading one lecture file can't hold a place in line longer than this
const RESERVE = 15;          // careful requests a day kept for lectures the student opens
const AHEAD = 2;             // rounds written up front
const MAX_MATERIAL = 90000;  // characters of lecture text sent along when there's no file
const JSON_ONLY = "Reply with JSON only: no code fences and nothing before or after it. Use exactly the shape the request shows inside its code block. For practice questions, reply {\"questions\":[ one object per question, in the shape shown ], \"end\": true} instead of one object per line.";

let deps = null;
/**
 * deps: { settings(), lectures(courseId), ensureDoc(courseId, lecture), saveFile(file), exams(), snippets(courseId, lectures),
 *   materials(items) (assignment instructions and files), homework(courseId, assignments) (JupyterHub notebooks) }
 */
export function initCurator(d) { deps = d; }

// ---------- small helpers ----------
const locks = new Map();
function withLock(name, fn) {
  const prev = locks.get(name) || Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(name, run.catch(() => {}));
  return run;
}
const get = async (k, d) => (await chrome.storage.local.get(k))[k] ?? d;
const getCL = () => get("checklists", {});
const saveCL = (key, change) => withLock("checklists", async () => {
  const all = await getCL();
  const rec = typeof change === "function" ? change(all[key]) : change;
  if (rec == null) { delete all[key]; } else all[key] = { ...rec, at: Date.now() };
  await chrome.storage.local.set({ checklists: all });
  return all[key];
});
// Two questions are the same when their wording, symbols and numbers are (versions with other numbers are fine).
const sameQuestion = (t) => String(t || "").toLowerCase().replace(/\{\w+\}/g, "#").replace(/[^a-z0-9#.]+/g, "");
const jobId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const POOL = { checklist: "careful", work: "careful", size: "careful", fix: "quick", part: "quick", rules: "quick", topup: "quick" };
const notify = (what = {}) => chrome.runtime.sendMessage({ type: "CURATED", ...what }).catch(() => {});

async function courseName(courseId) {
  const { snapshot } = await chrome.storage.local.get("snapshot");
  const c = snapshot?.courses?.find((x) => String(x.id) === String(courseId));
  return c ? c.code || c.name : "";
}

// ---------- status (what the panel shows when a student opens a lecture that isn't ready) ----------
const statusBuf = {};
let statusTimer = null;
function setStatus(key, patch) {
  if (patch.stage === "working" && !patch.step) delete patch.step;
  if (patch.stage && patch.stage !== statusBuf[key]?.stage) log("curator", `status ${key}: ${patch.stage}${patch.p != null ? ` ${Math.round(patch.p * 100)}%` : ""}`, patch.why ? { why: patch.why } : undefined);
  statusBuf[key] = { ...(statusBuf[key] || {}), ...patch, at: Date.now() };
  if (statusTimer) return;
  statusTimer = setTimeout(async () => {
    statusTimer = null;
    const cur = await get(STATUS, {});
    for (const [k, v] of Object.entries(statusBuf)) { cur[k] = { ...(cur[k] || {}), ...v }; delete statusBuf[k]; }
    // keep it small: finished lectures older than a day drop out
    for (const [k, v] of Object.entries(cur)) if (v.stage === "ready" && Date.now() - v.at > 864e5) delete cur[k];
    await chrome.storage.local.set({ [STATUS]: cur });
  }, 700);
}
async function timing(kind, ms, model) {
  const list = await get(TIMES, []);
  list.push({ k: kind, ms: Math.round(ms), m: String(model || "").replace(/^models\//, ""), at: Date.now() });
  await chrome.storage.local.set({ [TIMES]: list.slice(-80) });
}

// ---------- the job list ----------
const jobKey = (j) => `${j.kind}:${j.key}:${j.n ?? ""}:${(j.only || j.rulesOnly || []).join(",")}`;
async function getJobs() { return get(JOBS, []); }
const editJobs = (fn) => withLock("jobs", async () => { const list = await getJobs(); const out = await fn(list); await chrome.storage.local.set({ [JOBS]: out.slice(0, 400) }); return out; });

/** Adds jobs (no duplicates). front: before everything else (a lecture the student opened). */
export async function addJobs(jobs, { front = false } = {}) {
  let added = 0;
  await editJobs((list) => {
    const have = new Map(list.map((j) => [jobKey(j), j]));
    for (const j of jobs) {
      const k = jobKey(j);
      const old = have.get(k);
      if (old) { if (front) old.pri = Math.min(old.pri ?? 0, -Date.now()); continue; }
      const job = { ...j, id: jobId(), at: Date.now(), pri: front ? -Date.now() : j.pri ?? 9e15 };
      list.push(job); have.set(k, job); added++;
      if (job.kind === "checklist") setStatus(job.key, { stage: "queued", p: 0 });
    }
    return list;
  });
  pump();
  return added;
}
/** A lecture the student opened: its study set goes first (made now if it isn't on the list yet). */
export async function front(courseId, lecture) {
  const all = await getCL();
  const rec = all[lecture.key];
  log("curator", `opened ${lecture.key} "${lecture.title}"`, { has: rec ? (rec.ready === false ? "not ready" : "ready") : "nothing yet" });
  if (rec && rec.ready !== false) return { ready: true };
  const off = await whyOff();
  if (off) {
    log("curator", `can't curate right now: ${off}`);
    // still put it first, so it starts the moment the problem is fixed
    if (!rec && /^blocked/.test(off)) await editJobs((list) => (list.some((j) => j.key === lecture.key && j.kind === "checklist") ? list : [...list, { kind: "checklist", key: lecture.key, courseId, lecture: slim(lecture), id: jobId(), at: Date.now(), pri: -Date.now() }]));
    return { off, blocked: await get(BLOCKED, null) };
  }
  { const failed = await get(FAILED, {}); if (failed[lecture.key]) { delete failed[lecture.key]; await chrome.storage.local.set({ [FAILED]: failed }); } }
  // everything already waiting for this lecture goes first
  let waiting = 0;
  await editJobs((list) => { for (const j of list) if (j.key === lecture.key) { j.pri = -Date.now(); j.lecture = slim(lecture); if (LEADS.has(j.kind)) waiting++; } return list; });
  if (!rec) await addJobs([{ kind: "checklist", key: lecture.key, courseId, lecture: slim(lecture) }], { front: true });
  else if (!waiting && ![...running.values()].some((r) => r.job.key === lecture.key && LEADS.has(r.job.kind))) {
    // started before but nothing is waiting any more (a job gave up, or Chrome closed mid-way): carry on from where it stopped
    log("curator", `resuming ${lecture.key}: nothing was waiting for it`);
    await resume(lecture.key, { courseId, lecture: slim(lecture), pri: -Date.now() });
  } else pump();
  return { queued: true, blocked: await get(BLOCKED, null) };
}
// The lecture as listed (everything reading it needs: file, page, hub path…), minus what changes all the time.
const slim = (l) => { const { is_new, saved, visual, no_text, scanned, ...rest } = l || {}; return rest; };
/** Removes a lecture's waiting jobs (the student moved it out of Lectures). */
export async function dropLecture(key) {
  await editJobs((list) => list.filter((j) => j.key !== key));
  const cur = await get(STATUS, {}); delete cur[key]; await chrome.storage.local.set({ [STATUS]: cur });
}

// ---------- running ----------
const running = new Map(); // id → { pool, job }
let pumping = false, keepAlive = null;
function alive() {
  if (running.size && !keepAlive) keepAlive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20e3);
  if (!running.size && keepAlive) { clearInterval(keepAlive); keepAlive = null; }
}
/** Why curating can't run right now ("no key", "terms", "paused", "key check failed: …"), or null when it can. */
async function whyOff() {
  let rec = await getKey().catch(() => null);
  const s = await deps.settings();
  if (!rec?.key) return "no key";
  if (s.aiProvider !== "gemini-key") return `provider is "${s.aiProvider || "none"}"`;
  if (s.curatePaused === true) return "paused";
  if (await testMode()) return null; // developer test mode: no Google, so no key or usage needed
  if (!s.termsAccepted) return "terms";
  // the setup stopped working (bad key, API off, region): wait for a new key, trying again every half hour
  const b = await get(BLOCKED, null);
  if (b && Date.now() - b.at < 30 * 60e3) return `blocked: ${b.why}`;
  if (ownOther(rec)) return null;
  // a key whose models haven't been looked up yet (pasted, or synced from another computer)
  if (!rec.careful) {
    try { await setKey({ ...rec, ...(await checkKey(rec.key)), modelsAt: Date.now() }); rec = await getKey(); }
    catch (e) { await block(e); return `key check failed: ${e.message}`; }
  }
  return rec?.careful ? null : "no models found for this key";
}
let lastOff;
async function enabled() {
  const off = await whyOff();
  if (off !== lastOff) { log("curator", off ? `off: ${off}` : "on"); lastOff = off; }
  return !off;
}
/** A problem only the student can fix (the key stopped working, Google's API is off, region): every open lecture says so. */
async function block(e) {
  const b = { kind: e?.kind || "other", why: String(e?.message || e).slice(0, 200), at: Date.now() };
  log("curator", "blocked until the setup is fixed (tries again in 30 minutes, or when the key changes)", b);
  await chrome.storage.local.set({ [BLOCKED]: b });
  setTimeout(pump, 30 * 60e3 + 1000);
}
export const unblock = async () => { if (await get(BLOCKED, null)) { log("curator", "unblocked"); await chrome.storage.local.remove(BLOCKED); } };
/** Starts whatever can run now. Called after every change, by an alarm, and when a request finishes. */
let pumpAgain = false, lastWhy = "", healed = false;
export async function pump() {
  if (!deps) return;
  if (pumping) { pumpAgain = true; return; } // something changed mid-pump: run once more right after
  pumping = true; pumpAgain = false;
  let on = false;
  try {
    if (!(await enabled())) return;
    on = true;
    if (!healed) { healed = true; await heal().catch((e) => log("curator", "couldn't pick up half-done lectures", String(e?.message || e))); }
    const day = googleDay();
    const wait = await get(WAIT, {});
    const list = (await getJobs()).filter((j) => !running.has(j.id)).sort((a, b) => (a.pri ?? 0) - (b.pri ?? 0) || a.at - b.at);
    const busy = { careful: 0, quick: 0, small: 0 };
    for (const r of running.values()) busy[r.pool]++;
    let careLeft = null;
    const testing = await testMode();
    for (const j of list) {
      const pool = POOL[j.kind] || "quick";
      if ((wait[pool] === day && !testing) || busy[pool] >= cap(pool)) continue;
      if (j.notBefore && j.notBefore > Date.now()) continue;
      // one job per lecture at a time for its checklist (parts of a lecture can run side by side)
      if (j.kind !== "part" && [...running.values()].some((r) => r.job.key === j.key && r.job.kind === j.kind)) continue;
      if (pool === "careful" && (j.pri ?? 0) >= 0 && !testing) {
        careLeft ??= await carefulLeft().catch(() => 99);
        if (careLeft <= RESERVE) continue; // the rest of today's careful requests wait for lectures the student opens
        careLeft--;
      }
      busy[pool]++;
      running.set(j.id, { pool, job: j });
      log("curator", `start ${j.kind} ${j.key}${j.n != null ? ` part ${j.n}` : ""}`, { pool, pri: j.pri < 0 ? "opened" : "background", tries: j.tries || 0, running: { ...busy }, cap: cap(pool) });
      runJob(j, pool);
    }
    const left = list.filter((j) => !running.has(j.id));
    if (left.length) {
      const why = {};
      for (const j of left) {
        const pool = POOL[j.kind] || "quick";
        const r = wait[pool] === day ? `${pool}: used up today` : j.notBefore > Date.now() ? "retry later" : busy[pool] >= cap(pool) ? `${pool}: all ${cap(pool)} places busy` : "waiting (today's reserve kept for opened lectures)";
        why[r] = (why[r] || 0) + 1;
      }
      const sig = JSON.stringify(why);
      if (sig !== lastWhy) { log("curator", `waiting: ${left.length}`, why); lastWhy = sig; }
    } else lastWhy = "";
  } catch (e) { log("curator", "pump error", e); }
  finally { await updateBatch(on).catch(() => {}); pumping = false; alive(); if (pumpAgain) setTimeout(pump, 50); }
}

// The lectures being curated right now, for the panel's top bar ("Curating practice · 2 of 5 lectures ready"):
// keys: every lecture in this batch (title); active: the ones still in progress; now: the one running. A batch
// ends when nothing is left, and the next one starts counting from zero.
const BATCH = "curateBatch";
async function updateBatch(on) {
  const active = new Map();
  if (on) for (const j of [...(await getJobs()), ...[...running.values()].map((r) => r.job)]) if (LEADS.has(j.kind) && !active.has(j.key)) active.set(j.key, j.lecture?.title || "");
  const b = await get(BATCH, { keys: {} });
  if (!active.size) { if (Object.keys(b.keys || {}).length) await chrome.storage.local.set({ [BATCH]: { keys: {} } }); return; }
  const next = { keys: { ...(b.keys || {}) }, active: [...active.keys()].sort() };
  for (const [k, t] of active) if (!(k in next.keys)) next.keys[k] = t;
  const run = [...running.values()].filter((r) => LEADS.has(r.job.kind)).sort((x, y) => (x.job.pri ?? 0) - (y.job.pri ?? 0))[0];
  next.now = run ? run.job.lecture?.title || next.keys[run.job.key] || "" : "";
  next.paused = !running.size; // everything is waiting (Google busy, or today's usage used up)
  if (JSON.stringify(next) !== JSON.stringify({ keys: b.keys, active: b.active, now: b.now, paused: b.paused })) await chrome.storage.local.set({ [BATCH]: next });
}

async function runJob(j, pool) {
  const t0 = Date.now();
  try {
    const out = await ({ checklist: doChecklist, fix: doFix, part: doPart, rules: doPart, topup: doPart, work: doWork, size: doSize }[j.kind])(j);
    await timing(j.kind, Date.now() - t0, out?.model);
    await editJobs((list) => list.filter((x) => x.id !== j.id));
    await dropDraft(jobKey(j));
    await tally(j, "kept");
    log("curator", `done ${j.kind} ${j.key}${j.n != null ? ` part ${j.n}` : ""}`, { ms: Date.now() - t0, model: out?.model || null });
    unblock();
  } catch (e) {
    const kind = e instanceof GeminiError ? e.kind : "other";
    log("curator", `error in ${j.kind} ${j.key}${j.n != null ? ` part ${j.n}` : ""}`, { ms: Date.now() - t0, kind, error: e.message, perDay: !!e.perDay, rate: !!e.rate, retryMs: e.retryMs ?? null, tries: j.tries || 0 });
    if (kind === "limit" && e.perDay) {
      // this kind of request is used up for today: its jobs wait for tomorrow (the others carry on)
      const wait = await get(WAIT, {});
      wait[pool] = googleDay();
      await chrome.storage.local.set({ [WAIT]: wait });
      if (j.kind === "checklist") setStatus(j.key, { stage: "queued" });
    } else if (kind === "limit" || e.rate) {
      // only a per-minute limit: fewer at once for a few minutes, and this job tries again shortly (not counted as a failure)
      const busyNow = [...running.values()].filter((r) => r.pool === pool).length;
      slowed[pool] = { cap: Math.max(1, Math.min(cap(pool), busyNow) - 1), until: Date.now() + 3 * 60e3 };
      log("curator", `slowing ${pool} to ${slowed[pool].cap} at once for 3 minutes`);
      setStatus(j.key, { step: "Taking a short pause. Carrying on in a moment" });
      await editJobs((list) => { const x = list.find((y) => y.id === j.id); if (x) x.notBefore = Date.now() + Math.min(90e3, e.retryMs || 30e3); return list; });
      setTimeout(pump, Math.min(90e3, e.retryMs || 30e3) + 500);
    } else if ((kind === "busy" || kind === "offline" || /Frame with ID|No tab with id|tab was closed/i.test(e.message)) && (j.waits || 0) < 12) {
      // Google busy or the connection dropped: nothing wrong with the lecture, so this doesn't count as a failed try.
      // Waits a little longer each time (30 s up to 5 min); after about an hour of that it counts like any other error.
      const waits = (j.waits || 0) + 1, ms = Math.min(5 * 60e3, 30e3 * 2 ** (waits - 1));
      if (j.kind === "checklist" || (j.pri ?? 0) < 0) setStatus(j.key, { step: kind === "offline" ? "Connection dropped. Trying again in a moment" : "Google is busy. Trying again in a moment" });
      await editJobs((list) => { const x = list.find((y) => y.id === j.id); if (x) { x.waits = waits; x.notBefore = Date.now() + ms; } return list; });
      setTimeout(pump, ms + 500);
    } else if (kind === "key" || kind === "disabled" || kind === "region") {
      // nothing can run until the setup is fixed; the jobs stay, and open lectures say what to do
      await block(e);
    } else {
      // the lecture itself can't be read right now (Canvas has it locked, Canvas signed out, no captions): trying again
      // in a minute won't change that, so stop now and say why (opening it again tries again)
      const unreadable = !(e instanceof GeminiError) && /locked|Not signed in|can.t read it|no captions|JupyterHub first/i.test(e.message || "");
      const wasted = await tally(j, "wasted");
      // A lecture that already threw away several of Google's answers today stops until it's opened again, and a
      // careful request (about 20 a day) failing in the background isn't retried by itself: it waits for the student.
      const capped = wasted >= WASTE_CAP && (j.pri ?? 0) >= 0, carefulBg = (POOL[j.kind] || "quick") === "careful" && (j.pri ?? 0) >= 0;
      if (capped || carefulBg) log("curator", `${j.key}: not retrying in the background`, { wasted, kind: j.kind, why: capped ? "too many answers thrown away today" : "careful request" });
      const tries = unreadable || capped || carefulBg ? 3 : (j.tries || 0) + 1;
      // what Google wrote wasn't usable: the next try asks again (a draft is only kept across busy or closed Chrome)
      await dropDraft(jobKey(j));
      await editJobs((list) => {
        const x = list.find((y) => y.id === j.id);
        if (!x) return list;
        if (tries >= 3) {
          if (j.kind === "checklist") setStatus(j.key, { stage: "failed", p: 0, why: e.message });
          // a first round's top-up that keeps failing: open the lecture with what the round already has
          if (j.kind === "topup" && j.n === 1) markReady(j.key);
          return list.filter((y) => y.id !== j.id);
        }
        x.tries = tries; x.notBefore = Date.now() + tries * 60e3;
        return list;
      });
      if (tries >= 3 && j.kind !== "checklist") {
        if (capped) { const failed = await get(FAILED, {}); failed[j.key] = { at: Date.now(), why: String(e.message || e).slice(0, 200), untilOpened: true }; await chrome.storage.local.set({ [FAILED]: failed }); }
        await settle(j.key, j.id, e.message);
      }
      if (tries >= 3 && j.kind === "checklist") {
        const failed = await get(FAILED, {});
        failed[j.key] = { at: Date.now(), why: String(e.message || e).slice(0, 200), ...(capped || carefulBg ? { untilOpened: true } : {}) };
        await chrome.storage.local.set({ [FAILED]: failed });
      }
    }
  } finally {
    running.delete(j.id);
    alive();
    setTimeout(pump, 300);
  }
}

// ---------- the lecture itself ----------
// A job carries the lecture as it was when queued. A lecture picked up again later (resume) may only have the short
// record saved with its checklist (title, dates), without what's needed to read it (file id, page, hub path): take
// the full entry from the course's saved lecture list.
async function fullLecture(courseId, lecture) {
  try {
    const { lectureLists = {} } = await chrome.storage.local.get("lectureLists");
    const found = (lectureLists[courseId]?.list || []).find((l) => l.key === lecture.key);
    return found ? { ...lecture, ...slim(found) } : lecture;
  } catch { return lecture; }
}
async function material(courseId, lecture) {
  lecture = await fullLecture(courseId, lecture);
  const t0 = Date.now();
  log("lecture", `reading ${lecture.key} "${lecture.title}"`, { type: lecture.type, file: lecture.file_name || null });
  let timer;
  const doc = await Promise.race([
    deps.ensureDoc(courseId, lecture),
    new Promise((_, no) => { timer = setTimeout(() => no(new Error(`Reading "${lecture.title}" took too long.`)), MATERIAL_MS); }),
  ]).finally(() => clearTimeout(timer));
  log("lecture", `read ${lecture.key}`, { ms: Date.now() - t0, kind: doc?.kind || null, error: doc?.error || null, chars: String(doc?.analysis?.text || doc?.text || "").length, pages: doc?.analysis?.pageCount || null });
  if (!doc || doc.error) throw new Error(`Couldn't read "${lecture.title}"${doc?.error ? `: ${doc.error}` : ""}.`);
  const files = [], attached = [];
  let unit = "slide", pageCount = 0, text = "";
  const splitPages = (t, re) => t.split(re).reduce((acc, part, i, arr) => { if (i % 2 === 1) acc.push({ n: Number(part), text: arr[i + 1] || "" }); return acc; }, []);
  let pages = [];
  const safe = (n) => String(n || "lecture").replace(/[\\/:*?"<>|]+/g, "-").slice(0, 120);
  if (doc.kind === "file") {
    const a = doc.analysis || {};
    unit = /pptx|pdf/.test(a.format || "") || /\.(pptx|pdf)$/i.test(doc.file?.name || "") ? "slide" : "page";
    if (/^(markdown|html)$/.test(a.format || "")) unit = "slide";
    pageCount = a.pageCount || 0;
    text = a.text || "";
    pages = splitPages(text, /--- (?:Page|Slide|Sheet) (\d+) ---\n/);
    const opens = /^(pdf|pptx|docx|image)$/.test(a.format || doc.format || "") || /\.(pdf|pptx|docx|png|jpe?g|webp)$/i.test(doc.file?.name || "");
    if (opens && (doc.file?.size || 0) <= 30e6) { const name = safe(doc.file.name); files.push({ url: doc.file.url, name, size: doc.file.size, id: doc.file.id, type: doc.file.type, key: doc.file.key, version: doc.file.version }); attached.push(name); }
  } else if (doc.kind === "deck" || doc.kind === "notebook") {
    unit = doc.kind === "notebook" ? "cell" : doc.unit === "page" ? "page" : "slide";
    text = doc.text || "";
    pageCount = doc.kind === "notebook" ? doc.cells || 0 : doc.slides || 0;
    pages = splitPages(text, doc.kind === "notebook" ? /--- Cell (\d+) ---\n/ : /--- (?:Page|Slide) (\d+) ---\n/);
    for (const f of doc.figures || []) files.push({ url: f.url, name: f.name, size: f.size });
    return { doc, files, attached: [], unit, pageCount, pages, material: text.slice(0, MAX_MATERIAL) || "_(This lecture has no readable text.)_", lecture: lectureMeta(lecture, doc) };
  } else {
    text = doc.text || "";
    unit = doc.video ? "minute" : "section";
  }
  const backup = attached.length ? "" : text.trim() ? text.slice(0, MAX_MATERIAL) : "_(This lecture has no readable text.)_";
  return { doc, files, attached, unit, pageCount, pages, material: backup, fullText: text.slice(0, MAX_MATERIAL), lecture: lectureMeta(lecture, doc) };
}
const lectureMeta = (l, doc) => ({ key: l.key, docKey: doc?.key || l.doc_key || null, title: l.title, module: l.module, type: l.type, url: doc?.url || l.url || null });

// What Google already wrote for a job, kept until the job is finished: if Chrome closes (or the job fails later, at
// the answer check), running it again picks up from this instead of asking Google, and spending usage, again.
const DRAFTS = "curateDrafts";
// Google answers each job used (this run), and per lecture today: kept (the job finished) or wasted (it failed after).
const answers = new Map(), SPEND = "curateSpend", WASTE_CAP = 4;
async function tally(j, how) {
  const n = answers.get(jobKey(j)) || 0; answers.delete(jobKey(j));
  if (!n) return 0;
  return withLock("spend", async () => {
    let sp = await get(SPEND, {});
    if (sp.day !== googleDay()) sp = { day: googleDay(), by: {} };
    const e = sp.by[j.key] ||= { title: j.lecture?.title || "", kept: 0, wasted: 0 };
    e[how] += n;
    await chrome.storage.local.set({ [SPEND]: sp });
    return e.wasted;
  });
}
async function ask(text, files, { kind, onText, strict = true, noLite = false, m = null, draft = null }) {
  if (draft) {
    const kept = (await get(DRAFTS, {}))[draft];
    if (kept && Date.now() - kept.at < 864e5) { log("curator", `using what Google already wrote for ${draft}`, { model: kept.model }); onText?.(kept.text); return { text: kept.text, model: kept.model }; }
  }
  const r = await askNow(text, files, { kind, onText, strict, noLite, m });
  if (draft && r.model !== "test-mode") answers.set(draft, (answers.get(draft) || 0) + 1);
  if (draft) await withLock("drafts", async () => { const all = await get(DRAFTS, {}); all[draft] = { text: r.text, model: r.model, at: Date.now() }; await chrome.storage.local.set({ [DRAFTS]: all }); });
  return r;
}
const dropDraft = (draft) => withLock("drafts", async () => { const all = await get(DRAFTS, {}); if (!(draft in all)) return; delete all[draft]; await chrome.storage.local.set({ [DRAFTS]: all }); });
async function askNow(text, files, { kind, onText, strict = true, noLite = false, m = null }) {
  if (await testMode()) return fakeReply(text, { pageCount: m?.pageCount, onText });
  const rec = await getKey();
  // another service's key (Settings › Advanced): no files, so the lecture goes as its text
  if (ownOther(rec)) { if (m?.attached?.length && m.fullText) text += `\n\n## Lecture material (the attached file, as text)\n${m.fullText}`; files = []; }
  const parts = files.length ? await fileParts(files, rec.key, { save: deps.saveFile }) : [];
  return generate([{ role: "user", parts: [...parts, { text }] }], { kind, onText, strict, noLite, json: true, system: JSON_ONLY });
}

// ---------- 1. the checklist (careful) ----------
async function doChecklist(j) {
  setStatus(j.key, { stage: "working", p: 0.03, step: "Reading the lecture" });
  const m = await material(j.courseId, j.lecture);
  const course = await courseName(j.courseId);
  const expect = Math.max(8, Math.round((m.pageCount || 20) * 0.5));
  const r = await ask(checklistPrompt({ course, title: m.lecture.title, material: m.material, attached: m.attached, pageCount: m.pageCount, unit: m.unit }), m.files, {
    draft: jobKey(j), kind: "careful", noLite: true, m,
    onText: (t) => setStatus(j.key, { stage: "working", p: 0.05 + 0.37 * Math.min(1, (t.match(/"text"\s*:/g) || []).length / expect), step: "Listing what it teaches" }),
  });
  const parsed = parseChecklist(r.text);
  log("lecture", `${j.key}: checklist reply`, { sections: parsed.sections?.length || 0, items: (parsed.sections || []).reduce((a, x) => a + (x.items?.length || 0), 0), pages: m.pageCount, unit: m.unit, chars: r.text.length });
  if (!parsed.sections?.length) { keepReply(`${j.key}: checklist came back empty`, r.text, { pages: m.pageCount }); throw new Error("The checklist came back empty."); }
  const clamped = clampSlides(condense(parsed), m.pageCount);
  if (clamped.fixed) log("lecture", `${j.key}: checklist cited ${clamped.fixed} page(s) past the file's ${m.pageCount}; dropped them`);
  const cl = clamped.cl;
  const coverage = coverageOf(cl, m);
  log("lecture", `${j.key}: coverage`, { ok: coverage.ok, missing: coverage.missing, weak: Object.keys(coverage.weak || {}).length, contentPages: coverage.contentPages, covered: coverage.covered });
  await saveCL(j.key, {
    cl, parts: makeParts(cl), lecture: m.lecture, courseId: j.courseId, pageCount: m.pageCount, unit: m.unit, coverage, generated: {},
    ready: false, auto: !!j.auto, curated: true,
  });
  setStatus(j.key, { stage: "working", p: 0.45, step: "Checking every slide is covered" });
  // Slides the checklist missed are filled in before anything else; then the first rounds, all at once.
  if (!coverage.ok) await addJobs([{ kind: "fix", key: j.key, courseId: j.courseId, lecture: j.lecture, pri: j.pri, group: j.group, auto: j.auto }]);
  else await queueRounds(j);
  return r;
}
function coverageOf(cl, m) {
  if (m.unit !== "slide" && m.unit !== "page") return { ok: true, missing: [], weak: {}, contentPages: 0, covered: 0 };
  return checkCoverage(cl, { pageCount: m.pageCount || 0, pages: m.pages });
}
async function queueRounds(j) {
  const rec = (await getCL())[j.key];
  if (!rec) return;
  const todo = rec.parts.filter((p) => !rec.generated?.[p.n]).slice(0, AHEAD);
  await addJobs(todo.map((p) => ({ kind: "part", key: j.key, courseId: j.courseId, lecture: j.lecture, n: p.n, pri: j.pri, group: j.group, auto: j.auto })));
  if (!todo.length) await markReady(j.key);
}

// The jobs that lead to a lecture opening (a worked problem or a size estimate doesn't).
const LEADS = new Set(["checklist", "fix", "part", "topup", "rules"]);
/** A lecture that isn't ready and has nothing waiting: queue its next rounds, or open it with what it has. */
async function resume(key, { courseId, lecture, pri, auto } = {}) {
  const rec = (await getCL())[key];
  if (!rec || rec.ready !== false) return;
  if (!rec.cl?.sections?.length || !rec.parts?.length) {
    await saveCL(key, null);
    await addJobs([{ kind: "checklist", key, courseId: courseId ?? rec.courseId, lecture: lecture || slim(rec.lecture), pri, auto }], { front: (pri ?? 0) < 0 });
    return;
  }
  setStatus(key, { stage: "working", p: Math.max(0.5, statusBuf[key]?.p || 0), step: "Writing the first questions" });
  await queueRounds({ key, courseId: courseId ?? rec.courseId, lecture: lecture || slim(rec.lecture), pri, auto: auto ?? rec.auto });
}
/** The last job for a lecture gave up: if nothing else is waiting or running for it, open it with what it has. */
async function settle(key, self = null, why = "") {
  if ((await getJobs()).some((j) => j.key === key && LEADS.has(j.kind)) || [...running.entries()].some(([id, r]) => id !== self && r.job.key === key && LEADS.has(r.job.kind))) return;
  const rec = (await getCL())[key];
  if (!rec || rec.ready !== false) return;
  const has = Object.values(rec.generated || {}).some((g) => g?.at);
  if (has) { log("curator", `${key}: opening with the questions it has`); await markReady(key); setStatus(key, { stage: "ready", p: 1 }); }
  else setStatus(key, { stage: "failed", p: 0, why: why || "Couldn't finish this lecture's practice." });
}
/** Once per start: lectures left half-done (or with a "working" status nothing is behind) are picked up again. */
async function heal() {
  const [all, jobs, st, failed] = await Promise.all([getCL(), getJobs(), get(STATUS, {}), get(FAILED, {})]);
  const busyKeys = new Set(jobs.filter((j) => LEADS.has(j.kind)).map((j) => j.key));
  // checklists made before page numbers were checked: drop the ones the file doesn't have
  for (const [key, rec] of Object.entries(all)) {
    const c = clampSlides(rec?.cl, rec?.pageCount);
    if (c.fixed) { log("lecture", `${key}: checklist cited ${c.fixed} page(s) past the file's ${rec.pageCount}; dropped them`); await saveCL(key, (cur) => (cur ? { ...cur, cl: c.cl } : cur)); }
  }
  for (const [key, rec] of Object.entries(all)) {
    if (rec?.ready !== false || busyKeys.has(key) || failed[key]?.untilOpened) continue;
    log("curator", `resuming ${key} (left half-done)`);
    await resume(key, { pri: 5e14 });
  }
  let changed = false;
  for (const [key, v] of Object.entries(st)) {
    if ((v.stage === "working" || v.stage === "queued") && !busyKeys.has(key) && !all[key]) { delete st[key]; changed = true; }
  }
  if (changed) await chrome.storage.local.set({ [STATUS]: st });
}

// Filling in slides the checklist missed (quick; once).
async function doFix(j) {
  const rec = (await getCL())[j.key];
  if (!rec) return null;
  const m = await material(j.courseId, j.lecture);
  const weak = rec.coverage?.weak || {};
  // slides left out entirely, and slides whose key terms no item uses
  const missing = [...new Set([...(rec.coverage?.missing || []), ...Object.keys(weak).map(Number)])].sort((a, b) => a - b);
  let r = null;
  if (missing.length) {
    r = await ask(checklistFixPrompt({ title: m.lecture.title, slides: missing, terms: rec.coverage?.weak || {}, unit: m.unit, attached: m.attached }) + (m.material ? `\n\n## Lecture material\n${m.material}` : ""), m.files, { draft: jobKey(j), kind: "quick", m });
    const parsed = parseChecklist(r.text);
    if (parsed.sections?.length) {
      const cl = mergeChecklist(rec.cl, parsed, { keepOrder: false });
      await saveCL(j.key, (cur) => ({ ...(cur || rec), cl, parts: makeParts(cl), coverage: { ...coverageOf(cl, m), fixed: true } }));
    }
  }
  setStatus(j.key, { stage: "working", p: 0.5, step: "Writing the first questions" });
  await queueRounds(j);
  return r;
}

// ---------- 2. rounds of questions (quick), each checked before it's stored ----------
async function doPart(j) {
  const rec = (await getCL())[j.key];
  if (!rec) return null;
  const part = rec.parts.find((p) => p.n === j.n);
  if (!part) return null;
  // already made some other way (and not a fill-in)
  if (j.kind === "part" && rec.generated?.[j.n] && !j.only) { await afterRound(j, rec); return null; }
  const m = await material(j.courseId, j.lecture);
  const course = await courseName(j.courseId);
  const s = await deps.settings();
  const rule = (s.masteryLevel || {})[j.courseId] || "solid";
  const stats = (await get("itemStats", {}))[j.key] || {};
  const byId = new Map(allItems(rec.cl).map((it) => [it.id, it]));
  const earlier = j.rulesOnly ? [] : rec.parts.filter((p) => p.n < j.n).flatMap((p) => p.items).map((id) => byId.get(id)).filter(Boolean)
    .sort((a, b) => (itemLevel(stats[a.id], rule) === "mastered") - (itemLevel(stats[b.id], rule) === "mastered") || Math.random() - 0.5).slice(0, 5);
  const usePart = j.only ? { ...part, items: j.only } : part;
  log("questions", `${j.key} round ${j.n} (${j.kind}): asking for ${usePart.items.length} items`, { items: usePart.items, rulesOnly: j.rulesOnly || undefined });
  const text = partPrompt({ course, title: rec.lecture.title, cl: rec.cl, part: usePart, partsTotal: rec.parts.length, earlier, format: QUESTION_FORMAT, notebook: rec.unit === "cell", rulesOnly: j.rulesOnly || null, attached: m.attached, material: m.material, whole: true, noWork: true });
  const first = j.n === 1 && j.kind === "part";
  const r = await ask(text, m.files, {
    draft: jobKey(j), kind: "quick", m,
    onText: first ? (t) => setStatus(j.key, { stage: "working", p: 0.5 + 0.33 * Math.min(1, (t.match(/"type"\s*:/g) || []).length / 14), step: "Writing the first questions" }) : undefined,
  });
  if (first) setStatus(j.key, { stage: "working", p: 0.86, step: "Checking the answer keys" });
  const records = await storeChecked(r.text, { courseId: j.courseId, lecture: rec.lecture, part: j.n, m, rec, required: j.kind === "part" });
  // nothing passed the check: write this round again (counts as a try)
  if (!records.length && j.kind === "part") throw new Error("No questions passed the answer check.");
  // what this round covered
  const tested = new Set(records.flatMap((x) => x.items || []));
  const after = await saveCL(j.key, (cur) => {
    const c = cur || rec;
    const prev = c.generated?.[j.n];
    const missing = j.only ? (prev?.missing || []).filter((id) => !tested.has(id)) : part.items.filter((id) => !tested.has(id));
    return { ...c, generated: { ...(c.generated || {}), [j.n]: { ...(prev || {}), at: Date.now(), missing, ...(j.rulesOnly ? { rulesAsked: true } : {}) } } };
  });
  await afterRound(j, after);
  return r;
}
async function afterRound(j, rec) {
  const part0 = rec.parts.find((p) => p.n === j.n);
  const gen = rec.generated?.[j.n] || {};
  const missing = gen.missing || [];
  // Items the round didn't cover get one top-up (only those items). The first round only shows once it covers most
  // of its items, or once its top-up has run, so a lecture never opens with a thin first round.
  if (j.kind === "part" && missing.length && !gen.topupAsked) {
    await saveCL(j.key, (cur) => ({ ...cur, generated: { ...cur.generated, [j.n]: { ...cur.generated[j.n], topupAsked: true } } }));
    log("curator", `round ${j.n} of ${j.key} left ${missing.length} of ${part0?.items.length || "?"} items uncovered: topping up`, { missing });
    await addJobs([{ kind: "topup", key: j.key, courseId: j.courseId, lecture: j.lecture, n: j.n, only: missing, pri: j.pri, group: j.group, auto: j.auto }]);
  }
  if (j.n === 1 && rec.ready === false) {
    const covered = part0?.items.length ? 1 - missing.length / part0.items.length : 1;
    if (j.kind === "topup" || covered >= 0.6 || (j.kind === "part" && !missing.length)) await markReady(j.key);
    else setStatus(j.key, { stage: "working", p: 0.9, step: "Writing a few more questions" });
  }
  if (j.kind !== "part") return;
  // Every key rule of the part needs a question that depends on it: one short follow-up for any left over.
  const part = rec.parts.find((p) => p.n === j.n);
  const bank = (await allQuestions(j.courseId)).filter((q) => q.v === 2 && q.lectureKey === j.key && q.part === j.n);
  const ruled = new Set(bank.flatMap((q) => q.rules || []));
  const byId = new Map(allItems(rec.cl).map((it) => [it.id, it]));
  const rulesMissing = (part?.items || []).flatMap((id) => (byId.get(id)?.rules || []).filter((r) => r.key && !ruled.has(r.id)).map((r) => r.id));
  if (rulesMissing.length && !rec.generated?.[j.n]?.rulesAsked) {
    await saveCL(j.key, (cur) => ({ ...cur, generated: { ...cur.generated, [j.n]: { ...cur.generated[j.n], rulesAsked: true } } }));
    await addJobs([{ kind: "rules", key: j.key, courseId: j.courseId, lecture: j.lecture, n: j.n, rulesOnly: rulesMissing, pri: j.pri, group: j.group, auto: j.auto }]);
  }
  // An exam-style worked problem for parts with a method (careful): first for the lectures the next exam covers.
  if (part && partHasProcedure(rec.cl, part) && !rec.work?.[j.n]) {
    const pri = j.group === 1 || (j.pri ?? 0) < 0 ? (j.pri ?? 0) + 0.5 : 2.5e15 + (j.pri ?? 0) / 1e3;
    await addJobs([{ kind: "work", key: j.key, courseId: j.courseId, lecture: j.lecture, n: j.n, pri, auto: j.auto }]);
  }
}
async function markReady(key) {
  await saveCL(key, (cur) => (cur ? { ...cur, ready: true } : cur));
  setStatus(key, { stage: "ready", p: 1 });
  notify({ key, ready: true });
}

// One exam-style problem to work out on paper (careful).
async function doWork(j) {
  const rec = (await getCL())[j.key];
  const part = rec?.parts.find((p) => p.n === j.n);
  if (!part || rec.work?.[j.n]) return null;
  const m = await material(j.courseId, j.lecture);
  const course = await courseName(j.courseId);
  const r = await ask(workPrompt({ course, title: rec.lecture.title, cl: rec.cl, part, attached: m.attached, material: m.material, format: QUESTION_FORMAT }), m.files, { draft: jobKey(j), kind: "careful", noLite: true, m });
  await storeChecked(r.text, { courseId: j.courseId, lecture: rec.lecture, part: j.n, m, rec, only: ["work"] });
  await saveCL(j.key, (cur) => ({ ...cur, work: { ...(cur.work || {}), [j.n]: Date.now() } }));
  return r;
}

// ---------- study plan: how long each assignment takes (careful; once per assignment, from its real files) ----------
export async function sizeAssignments(refs) {
  const { planSizes = {}, snapshot } = await chrome.storage.local.get(["planSizes", "snapshot"]);
  const due = (ref) => { const [, cid, id] = ref.split(":"); return snapshot?.courses?.find((c) => String(c.id) === cid)?.assignments?.find((a) => String(a.id) === id)?.due_at || null; };
  const need = refs.filter((r) => !planSizes[r] || planSizes[r].due !== due(r));
  const jobs = [];
  for (let i = 0; i < need.length; i += 4) jobs.push({ kind: "size", key: `size:${need.slice(i, i + 4).join(",")}`, refs: need.slice(i, i + 4), pri: 0.5e15 + i });
  if (jobs.length) await addJobs(jobs);
  return jobs.length;
}
async function doSize(j) {
  const { snapshot } = await chrome.storage.local.get("snapshot");
  const items = j.refs.map((ref) => {
    const [, cid, id] = ref.split(":");
    const c = snapshot?.courses?.find((x) => String(x.id) === cid);
    const a = c?.assignments?.find((x) => String(x.id) === id);
    return a ? { ref, courseId: c.id, id: a.id, name: a.name, course: c.code || c.name, due: new Date(a.due_at).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }), due_at: a.due_at, points: a.points, kind: a.kind, details: a.details } : null;
  }).filter(Boolean);
  if (!items.length) return null;
  const mats = await deps.materials({ items: items.filter((a) => a.kind !== "quiz").map((a) => ({ courseId: a.courseId, id: a.id })) }).catch(() => ({}));
  const hw = {};
  for (const cid of new Set(items.map((a) => a.courseId))) Object.assign(hw, await deps.homework(cid, items.filter((a) => a.courseId === cid).map((a) => ({ id: a.id, name: a.name }))).catch(() => ({})));
  const files = [];
  for (const a of items) {
    a.files = (mats[`${a.courseId}:${a.id}`]?.files || []).map((f) => {
      const pdf = f.url && /pdf|image/.test(f.type || "") && (f.size || 0) < 15e6 && files.length < 5;
      if (pdf) files.push({ name: f.name, url: f.url });
      return { name: f.name, text: pdf ? "" : f.text, attached: pdf, note: f.note || f.skipped };
    });
    if (hw[a.id]) a.files.push({ name: `${hw[a.id].name} (JupyterHub: questions and data only)`, text: hw[a.id].text });
  }
  const lectures = [];
  const s = await deps.settings();
  const { aiKinds = {} } = await chrome.storage.local.get("aiKinds");
  for (const cid of new Set(items.map((a) => a.courseId))) for (const l of (await lecturesOf(cid).catch(() => [])).filter((x) => STUDY_TYPES.includes(x.type) && lectureKind(x, s.lectureKindOverride || {}, s.moduleKindOverride || {}, aiKinds) === "lecture")) lectures.push({ code: `L${lectures.length + 1}`, title: l.title, key: l.key });
  const shown = lectures.slice(0, 80);
  const r = await ask(sizesPrompt({ items, lectures: shown }), files, { kind: "careful", noLite: true });
  const found = parseSizes(r.text);
  const codes = Object.fromEntries(shown.map((l) => [l.code, l.key]));
  await withLock("planSizes", async () => {
    const { planSizes = {} } = await chrome.storage.local.get("planSizes");
    for (const [ref, sz] of Object.entries(found)) {
      const needKeys = [...new Set(sz.needs.map((n) => codes[(String(n).match(/\bL\d+\b/i) || [""])[0].toUpperCase()]).filter(Boolean))];
      planSizes[ref] = { ...sz, needKeys, at: Date.now(), due: items.find((a) => a.ref === ref)?.due_at || null };
    }
    await chrome.storage.local.set({ planSizes });
  });
  notify({ plan: true });
  return r;
}

// Parses a reply, checks every answer key (a separate request), and stores only what passes.
async function storeChecked(text, { courseId, lecture, part, m, rec, only = null, required = true }) {
  const raw = parseQuestions(text);
  // every question that doesn't make it is counted with its reason (developer log), so a thin round can be explained
  const drops = {};
  const each = [];
  const dropped = (why, q = null) => {
    drops[why] = (drops[why] || 0) + 1;
    each.push({ why: String(why).slice(0, 160), type: q?.type || null, q: String(q?.prompt || q?.question || "").slice(0, 140) });
  };
  let qs = [];
  for (const x of raw) {
    const q = normalize(x);
    if (!q) { dropped(lastReject(), x); continue; }
    const bad = recipeProblem(q);
    if (bad) { dropped(bad, q); continue; }
    qs.push(q);
  }
  if (only) qs = qs.filter((q) => only.includes(q.type));
  // the same question twice (in this reply, or already saved for this lecture)
  const have = new Set((await allQuestions(courseId)).filter((q) => q.lectureKey === lecture.key).map((q) => sameQuestion(q.prompt)));
  qs = qs.filter((q) => { const k = sameQuestion(q.prompt); if (have.has(k)) { dropped("repeats a question", q); return false; } have.add(k); return true; });
  const round = `${lecture.key} round ${part}`;
  if (!qs.length) {
    log("questions", `${round}: none usable`, { returned: raw.length, dropped: drops, each, replyChars: String(text || "").length, starts: String(text || "").slice(0, 120), ends: String(text || "").slice(-120) });
    keepReply(`${round}: none usable`, text, { returned: raw.length, dropped: drops });
    // a first try with nothing usable is tried again; a top-up or follow-up that adds nothing just ends
    if (required) throw new Error("No complete questions came back.");
    return [];
  }
  const { drop: wrong, why, badRules } = await checkAnswers(qs, m, rec);
  for (const i of wrong) dropped(`answer check: ${why[i] || "marked answer wrong"}`, qs[i]);
  qs = qs.filter((_, i) => !wrong.has(i));
  if (badRules.length) {
    // rules the check found aren't what the lecture says: kept out of flashcards and the review sheet
    await saveCL(lecture.key, (cur) => cur && ({ ...cur, cl: { ...cur.cl, sections: cur.cl.sections.map((sec) => ({ ...sec, items: sec.items.map((it) => ({ ...it, rules: (it.rules || []).map((r) => { const b = badRules.find((x) => x.id === r.id); return b ? { ...r, bad: b.why || true } : r; }) })) })) } }));
  }
  log("questions", `${round}: kept ${qs.length} of ${raw.length}`, { dropped: drops, each: each.length ? each : undefined, badRules: badRules.length ? badRules : undefined, items: [...new Set(qs.flatMap((q) => q.items))], types: qs.reduce((a, q) => ({ ...a, [q.type]: (a[q.type] || 0) + 1 }), {}) });
  if (raw.length && each.length >= raw.length / 2) keepReply(`${round}: kept ${qs.length} of ${raw.length}`, text, { dropped: drops });
  if (!qs.length) return [];
  const batch = Date.now();
  const records = qs.map((q) => {
    const [r] = toRecordsV2([q], { courseId, lecture, part, mode: "mastery", batch });
    const sec = rec.cl.sections.find((s) => s.items.some((it) => it.id === q.items[0]));
    if (sec) r.topic = sec.title;
    return r;
  });
  await addQuestions(records);
  notify({ key: lecture.key, questions: records.length });
  return records;
}

/** Does a fresh-numbers question hold up? (lib/qtypes.js › recipeProblem) */
export const recipeSane = (q) => !recipeProblem(q);

// A second, independent look at the answer keys: a different model works each question out itself with the text of
// the slide it cites, and lists any whose marked answer is wrong (or not the only right one). Also catches a question
// whose cited slide doesn't exist. Returns the positions to drop.
const CHECKABLE = new Set(["mcq", "multi", "tf", "match", "order", "error", "numeric", "steps", "work"]);
async function checkAnswers(qs, m, rec = null) {
  const pages = Object.fromEntries((m.pages || []).map((p) => [p.n, String(p.text || "").trim()]));
  const drop = new Set(), why = {};
  // a source that isn't there: the question points somewhere it can't have come from
  if (m.pageCount) qs.forEach((q, i) => { if (q.slide && (q.slide < 1 || q.slide > m.pageCount)) { drop.add(i); why[i] = "cites a page that doesn't exist"; } });
  const sent = qs.map((q, i) => ({ q, i })).filter((x) => !drop.has(x.i) && CHECKABLE.has(x.q.type));
  // What the lecture says about each question's ideas, from the checklist (written by the careful model from the
  // pages themselves). For handwritten or scanned slides this is the only text there is, and it's what catches a
  // true/false key that contradicts the lecture.
  const byId = new Map(rec ? allItems(rec.cl).map((it) => [it.id, it]) : []);
  const lectureSays = (q) => {
    const out = [];
    for (const id of q.items || []) {
      const it = byId.get(id);
      if (!it) continue;
      out.push(`${id}: ${it.text}`);
      for (const r of it.rules || []) if (!r.bad && (!q.rules?.length || q.rules.includes(r.id))) out.push(`${r.id}: ${r.text}`);
    }
    return out.join("\n").slice(0, 1500);
  };
  // The rules this round's questions rest on are checked too: they become flashcards and the review sheet.
  const ruleIds = [...new Set(sent.flatMap((x) => x.q.items || []))].flatMap((id) => (byId.get(id)?.rules || []).filter((r) => !r.bad).map((r) => ({ id: r.id, cue: r.cue, text: r.text, slides: byId.get(id)?.slides || [] }))).slice(0, 30);
  if (!sent.length && !ruleIds.length) return { drop, why, badRules: [] };
  const show = (q) => {
    const d = q.data || {};
    const o = { type: q.type, question: q.prompt };
    if (d.recipe?.formula) {
      const ex = instantiate(d.recipe);
      if (ex) { o.question = fill(q.prompt, ex.vars); o.marked_answer = Number(ex.answer.toFixed(d.recipe.decimals ?? 4)); o.note = "the numbers change each time; check the method and this answer"; }
    }
    if (d.options) o.options = d.options;
    if (q.type === "mcq") o.marked_answer = d.options?.[d.answer];
    if (q.type === "multi") o.marked_answers = (d.answers || []).map((a) => d.options?.[a]);
    if (q.type === "tf") { o.marked_answer = d.answer ? "True" : "False"; if (d.reasons?.length && d.reason >= 0) o.marked_reason = d.reasons[d.reason]; }
    if (d.pairs) o.marked_pairs = d.pairs;
    if (q.type === "order") o.marked_order = d.steps;
    if (q.type === "work") { o.marked_answer = d.answer; o.rounded_to_decimals = d.decimals; o.marked_solution = (d.steps || []).map((s, i) => `${i + 1}. ${s.work}`).join("\n"); if (d.plan) o.marked_approach = d.plan.options?.[d.plan.answer]; }
    if (q.type === "error") { o.lines = d.lines; o.marked_wrong_line = (d.lines || [])[d.wrong]; o.fix = d.fix; }
    if (q.type === "numeric" && !d.recipe?.formula) o.marked_answer = d.answer;
    if (d.unit) o.unit = d.unit;
    if (q.type === "steps") o.marked_solution = d.example;
    if (q.explanation) o.author_explanation = q.explanation;
    const slide = q.slide && pages[q.slide];
    if (slide && slide.length > 40) o.lecture_slide = slide.slice(0, 1200);
    const says = lectureSays(q);
    if (says) o.what_the_lecture_says = says;
    return o;
  };
  const text = `# Check these practice questions\n\nEach question below shows the answer its author marked as correct, the author's explanation, and what the lecture says about it (the text of the slide when there is one, and the lecture's own points for this idea). For each question, work it out yourself first, using the lecture's definitions and notation, then compare with the marked answer. List a question when the marked answer is wrong, when more than one option is equally correct, when the marked answer disagrees with the author's own explanation or reason, or when it contradicts what the lecture says. Don't list a question just because it's hard, or because you'd word it differently.\n\n${ruleIds.length ? "Then check the lecture points listed under \"Points\" (each is a short question and its answer, shown to students as a flashcard). List a point only when its answer is wrong, or doesn't answer its own question. Don't list a point for being brief.\n\n" : ""}Reply with ONLY this JSON (empty lists if everything is right): {"wrong":[{"n":3,"why":"<a few words>"}],"bad_points":[{"id":"2.3b","why":"<a few words>"}],"end":true}\n\n${sent.map((x, k) => `## Question ${k + 1}\n${JSON.stringify(show(x.q))}`).join("\n\n")}${ruleIds.length ? `\n\n## Points\n${ruleIds.map((r) => `- ${r.id} (slide ${r.slides.join(", ") || "?"}): Q: ${r.cue || "(no question)"} A: ${r.text}`).join("\n")}` : ""}`;
  // Handwritten or scanned slides have no text to check against: a Flash-Lite model (not the small Gemma) does those.
  const scanned = sent.some((x) => !(x.q.slide && (pages[x.q.slide] || "").length > 40));
  let reply;
  for (let attempt = 0; ; attempt++) {
    try { reply = (await testMode() ? await fakeReply(text) : await generate([{ role: "user", parts: [{ text }] }], { kind: scanned ? "quick" : "check", json: true, strict: true })).text; break; }
    catch (e) { if (attempt >= 1 || (e instanceof GeminiError && e.kind === "limit")) throw e; }
  }
  const mm = String(reply).match(/\{[\s\S]*\}/);
  if (!mm) throw new Error("The answer check didn't come back.");
  const o = JSON.parse(mm[0]);
  for (const w of o.wrong || []) { const x = sent[Number(w.n) - 1]; if (x) { drop.add(x.i); why[x.i] = String(w.why || "").slice(0, 120); } }
  const known = new Set(ruleIds.map((r) => r.id));
  const badRules = (o.bad_points || []).filter((b) => known.has(String(b.id))).map((b) => ({ id: String(b.id), why: String(b.why || "").slice(0, 120) }));
  return { drop, why, badRules };
}

// ---------- deciding what to curate, and in what order ----------
const lectureCache = new Map(); // courseId → { at, list }
async function lecturesOf(courseId) {
  const hit = lectureCache.get(courseId);
  if (hit && Date.now() - hit.at < 30 * 60e3) return hit.list;
  const list = await deps.lectures(courseId);
  lectureCache.set(courseId, { at: Date.now(), list });
  return list;
}
export function forgetLectures(courseId = null) { if (courseId == null) lectureCache.clear(); else lectureCache.delete(courseId); }

/**
 * Every core lecture that isn't curated yet, most needed first: [{ c, l, group, pri }].
 * group 1: what the next exam in its course covers (since the exam before it); 2: posted in the last two weeks;
 * 3: the rest of the term, newest first. Courses take turns within a group.
 */
export async function plan({ sort = true } = {}) {
  const s = await deps.settings();
  const { snapshot } = await chrome.storage.local.get("snapshot");
  const hidden = new Set(s.hiddenCourses || []);
  const courses = (snapshot?.courses || []).filter((c) => !hidden.has(c.id));
  const exams = await deps.exams().catch(() => []);
  const failed = await get(FAILED, {});
  const { aiQueueSkip = [] } = await chrome.storage.local.get("aiQueueSkip");
  const skip = new Set(aiQueueSkip);
  const now = Date.now();
  const byCourse = [];
  for (const c of courses) {
    let list;
    try { list = await lecturesOf(c.id); } catch { continue; }
    if (sort) {
      const since = (await get("curateTriageAt", {}))[c.id] || 0;
      if (now - since > 6 * 3600e3) {
        if (!(await testMode())) {
          await triageCourse(c, list, { settings: s, snippets: deps.snippets }).catch(() => 0);
          const stamps = await get("curateTriageAt", {}); stamps[c.id] = Date.now(); await chrome.storage.local.set({ curateTriageAt: stamps });
        }
      }
    }
    const { aiKinds = {}, checklists = {} } = await chrome.storage.local.get(["aiKinds", "checklists"]);
    const mine = s.lectureKindOverride || {};
    const ex = exams.filter((e) => String(e.courseId) === String(c.id)).map((e) => Date.parse(e.date)).filter(Number.isFinite).sort((a, b) => a - b);
    const next = ex.find((t) => t > now - 864e5);
    const prev = next ? [...ex].reverse().find((t) => t < next && t < now) : null;
    const rows = [];
    const seen = new Set();
    for (const l of list) {
      if (!STUDY_TYPES.includes(l.type) || checklists[l.key] || skip.has(l.key) || seen.has(l.key)) continue;
      seen.add(l.key);
      // notebooks brought in from JupyterHub are only curated when the student opens one
      if (l.module_id === "jhub") continue;
      if (lectureKind(l, mine, s.moduleKindOverride || {}, aiKinds) !== "lecture") continue;
      if (lectureTier(l, s.lectureTierOverride || {}, aiKinds) !== "priority") continue;
      if (!mine[l.key] && !autoReady(l, aiKinds)) continue;
      if (failed[l.key] && (failed[l.key].untilOpened || now - failed[l.key].at < 6 * 3600e3)) continue;
      const t = Date.parse(l.date || "");
      const group = next && Number.isFinite(t) && t <= next && (!prev || t > prev) ? 1 : Number.isFinite(t) && now - t < 14 * 864e5 ? 2 : 3;
      rows.push({ c, l, group, t: Number.isFinite(t) ? t : 0, exam: group === 1 ? next : null });
    }
    rows.sort((a, b) => a.group - b.group || b.t - a.t);
    byCourse.push(rows);
  }
  // Newest first, across every course: the lecture posted most recently is curated first (one the student opens
  // jumps ahead of all of these). Lectures without a date go last, latest module first.
  const out = byCourse.flat().sort((a, b) => (b.t > 0) - (a.t > 0) || b.t - a.t || (b.l.order ?? 0) - (a.l.order ?? 0));
  return out.map((r, i) => ({ ...r, pri: 1e15 + i }));
}

/** Keeps the list in step with the courses: every core lecture not curated yet is on it, in the right order. */
let planning = false, lastPlan = 0;
export async function refresh({ force = false } = {}) {
  if (!deps || planning || !(await enabled())) return;
  if (!force && Date.now() - lastPlan < 20 * 60e3) { pump(); return; }
  planning = true;
  try {
    const rows = await plan();
    lastPlan = Date.now();
    const want = new Map(rows.map((r) => [r.l.key, r]));
    await editJobs((list) => {
      // automatic checklists that aren't wanted any more (moved out of Lectures, already made) come off
      // and nothing for a JupyterHub notebook runs by itself (only rounds for one the student opened)
      const keep = list.filter((j) => !(j.auto && j.kind === "checklist" && !want.has(j.key)) && !(/:J:/.test(j.key) && j.auto && (j.pri ?? 0) >= 0));
      const have = new Set(keep.filter((j) => j.kind === "checklist").map((j) => j.key));
      for (const j of keep) { const r = want.get(j.key); if (r && j.auto && (j.pri ?? 0) >= 0) { j.pri = r.pri; j.group = r.group; } }
      for (const r of rows) if (!have.has(r.l.key)) {
        keep.push({ kind: "checklist", key: r.l.key, courseId: r.c.id, lecture: slim(r.l), pri: r.pri, group: r.group, auto: true, id: jobId(), at: Date.now() });
        setStatus(r.l.key, { stage: "queued", p: 0 });
      }
      return keep;
    });
  } finally { planning = false; }
  pump();
}

/** What's waiting and running (for problem reports). */
export async function summary() {
  const list = await getJobs();
  const by = {};
  for (const j of list) by[j.kind] = (by[j.kind] || 0) + 1;
  return { waiting: by, running: [...running.values()].map((r) => r.job.kind), wait: await get(WAIT, {}), timings: (await get(TIMES, [])).slice(-15) };
}
export const curateKeys = { JOBS, STATUS, TIMES, BATCH };
