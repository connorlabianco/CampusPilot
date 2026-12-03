// Curating: every core lecture's practice is made in the background, with the panel open or closed, as soon as
// the student's free Google key is set up. Runs in the service worker (background.js wires it up).
//
// Order: sort first (cheap requests only: which items are real core lectures), then the lectures the next exam in
// each course covers, then this and last week's, then the rest of the term, newest first. A lecture the student
// opens jumps to the front.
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
import { checklistPrompt, checklistFixPrompt, parseChecklist, mergeChecklist, checkCoverage, makeParts, allItems, condense, partPrompt, workPrompt, partHasProcedure, itemLevel } from "./checklist.js";
import { QUESTION_FORMAT, parseQuestions, normalize, toRecordsV2 } from "./qtypes.js";
import { allQuestions, addQuestions, deleteQuestions } from "./quiz.js";
import { instantiate, fill } from "./formula.js";
import { lectureKind, lectureTier, autoReady, STUDY_TYPES } from "./lecturekind.js";
import { triageCourse } from "./triage.js";
import { sizesPrompt, parseSizes } from "./planner.js";

const JOBS = "curateJobs", STATUS = "curateStatus", TIMES = "curateTimings", WAIT = "curateWait", FAILED = "curateFailed";
const SLOTS = { careful: 3, quick: 3, small: 2 }; // requests running at once per kind (each model has its own per-minute limit)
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
  if (rec && rec.ready !== false) return false;
  // everything already waiting for this lecture goes first
  await editJobs((list) => { for (const j of list) if (j.key === lecture.key) j.pri = -Date.now(); return list; });
  if (!rec) await addJobs([{ kind: "checklist", key: lecture.key, courseId, lecture: slim(lecture) }], { front: true });
  else pump();
  return true;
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
async function enabled() {
  let rec = await getKey().catch(() => null);
  const s = await deps.settings();
  if (!rec?.key || s.aiProvider !== "gemini-key" || s.curatePaused === true || !s.termsAccepted) return false;
  if (ownOther(rec)) return true;
  // a key whose models haven't been looked up yet (pasted, or synced from another computer)
  if (!rec.careful) {
    try { await setKey({ ...rec, ...(await checkKey(rec.key)), modelsAt: Date.now() }); rec = await getKey(); } catch { return false; }
  }
  return !!rec?.careful;
}
/** Starts whatever can run now. Called after every change, by an alarm, and when a request finishes. */
export async function pump() {
  if (!deps || pumping) return;
  pumping = true;
  try {
    if (!(await enabled())) return;
    const day = googleDay();
    const wait = await get(WAIT, {});
    const list = (await getJobs()).filter((j) => !running.has(j.id)).sort((a, b) => (a.pri ?? 0) - (b.pri ?? 0) || a.at - b.at);
    const busy = { careful: 0, quick: 0, small: 0 };
    for (const r of running.values()) busy[r.pool]++;
    let careLeft = null;
    for (const j of list) {
      const pool = POOL[j.kind] || "quick";
      if (wait[pool] === day || busy[pool] >= SLOTS[pool]) continue;
      if (j.notBefore && j.notBefore > Date.now()) continue;
      // one job per lecture at a time for its checklist (parts of a lecture can run side by side)
      if (j.kind !== "part" && [...running.values()].some((r) => r.job.key === j.key && r.job.kind === j.kind)) continue;
      if (pool === "careful" && (j.pri ?? 0) >= 0) {
        careLeft ??= await carefulLeft().catch(() => 99);
        if (careLeft <= RESERVE) continue; // the rest of today's careful requests wait for lectures the student opens
        careLeft--;
      }
      busy[pool]++;
      running.set(j.id, { pool, job: j });
      runJob(j, pool);
    }
  } finally { pumping = false; alive(); }
}

async function runJob(j, pool) {
  const t0 = Date.now();
  try {
    const out = await ({ checklist: doChecklist, fix: doFix, part: doPart, rules: doPart, topup: doPart, work: doWork, size: doSize }[j.kind])(j);
    await timing(j.kind, Date.now() - t0, out?.model);
    await editJobs((list) => list.filter((x) => x.id !== j.id));
  } catch (e) {
    const kind = e instanceof GeminiError ? e.kind : "other";
    if (kind === "limit") {
      // this kind of request is used up for today: its jobs wait for tomorrow (the others carry on)
      const wait = await get(WAIT, {});
      wait[pool] = googleDay();
      await chrome.storage.local.set({ [WAIT]: wait });
    } else if (kind === "key" || kind === "disabled" || kind === "region") {
      // nothing can run until the setup is fixed; the jobs stay
    } else {
      const tries = (j.tries || 0) + 1;
      await editJobs((list) => {
        const x = list.find((y) => y.id === j.id);
        if (!x) return list;
        if (tries >= 3) {
          if (j.kind === "checklist") setStatus(j.key, { stage: "failed", p: 0, why: e.message });
          return list.filter((y) => y.id !== j.id);
        }
        x.tries = tries; x.notBefore = Date.now() + tries * 60e3;
        return list;
      });
      if (tries >= 3 && j.kind === "checklist") {
        const failed = await get(FAILED, {});
        failed[j.key] = { at: Date.now(), why: String(e.message || e).slice(0, 200) };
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
async function material(courseId, lecture) {
  const doc = await deps.ensureDoc(courseId, lecture);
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

async function ask(text, files, { kind, onText, strict = true, noLite = false, m = null }) {
  const rec = await getKey();
  // another service's key (Settings › Advanced): no files, so the lecture goes as its text
  if (ownOther(rec)) { if (m?.attached?.length && m.fullText) text += `\n\n## Lecture material (the attached file, as text)\n${m.fullText}`; files = []; }
  const parts = files.length ? await fileParts(files, rec.key, { save: deps.saveFile }) : [];
  return generate([{ role: "user", parts: [...parts, { text }] }], { kind, onText, strict, noLite, json: true, system: JSON_ONLY });
}

// ---------- 1. the checklist (careful) ----------
async function doChecklist(j) {
  setStatus(j.key, { stage: "working", p: 0.03 });
  const m = await material(j.courseId, j.lecture);
  const course = await courseName(j.courseId);
  const expect = Math.max(8, Math.round((m.pageCount || 20) * 0.5));
  const r = await ask(checklistPrompt({ course, title: m.lecture.title, material: m.material, attached: m.attached, pageCount: m.pageCount, unit: m.unit }), m.files, {
    kind: "careful", noLite: true, m,
    onText: (t) => setStatus(j.key, { stage: "working", p: 0.05 + 0.37 * Math.min(1, (t.match(/"text"\s*:/g) || []).length / expect) }),
  });
  const parsed = parseChecklist(r.text);
  if (!parsed.sections?.length) throw new Error("The checklist came back empty.");
  const cl = condense(parsed);
  const coverage = coverageOf(cl, m);
  await saveCL(j.key, {
    cl, parts: makeParts(cl), lecture: m.lecture, courseId: j.courseId, pageCount: m.pageCount, unit: m.unit, coverage, generated: {},
    ready: false, auto: !!j.auto, curated: true,
  });
  setStatus(j.key, { stage: "working", p: 0.45 });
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
    r = await ask(checklistFixPrompt({ title: m.lecture.title, slides: missing, terms: rec.coverage?.weak || {}, unit: m.unit, attached: m.attached }) + (m.material ? `\n\n## Lecture material\n${m.material}` : ""), m.files, { kind: "quick", m });
    const parsed = parseChecklist(r.text);
    if (parsed.sections?.length) {
      const cl = mergeChecklist(rec.cl, parsed, { keepOrder: false });
      await saveCL(j.key, (cur) => ({ ...(cur || rec), cl, parts: makeParts(cl), coverage: { ...coverageOf(cl, m), fixed: true } }));
    }
  }
  setStatus(j.key, { stage: "working", p: 0.5 });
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
  const text = partPrompt({ course, title: rec.lecture.title, cl: rec.cl, part: usePart, partsTotal: rec.parts.length, earlier, format: QUESTION_FORMAT, notebook: rec.unit === "cell", rulesOnly: j.rulesOnly || null, attached: m.attached, material: m.material, whole: true, noWork: true });
  const first = j.n === 1 && j.kind === "part";
  const r = await ask(text, m.files, {
    kind: "quick", m,
    onText: first ? (t) => setStatus(j.key, { stage: "working", p: 0.5 + 0.33 * Math.min(1, (t.match(/"type"\s*:/g) || []).length / 14) }) : undefined,
  });
  if (first) setStatus(j.key, { stage: "working", p: 0.86 });
  const records = await storeChecked(r.text, { courseId: j.courseId, lecture: rec.lecture, part: j.n, m, rec });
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
  if (j.kind === "part" && j.n === 1) await markReady(j.key);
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
  const r = await ask(workPrompt({ course, title: rec.lecture.title, cl: rec.cl, part, attached: m.attached, material: m.material, format: QUESTION_FORMAT }), m.files, { kind: "careful", noLite: true, m });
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
async function storeChecked(text, { courseId, lecture, part, m, rec, only = null }) {
  const raw = parseQuestions(text);
  let qs = raw.map(normalize).filter(Boolean).filter(recipeSane);
  if (only) qs = qs.filter((q) => only.includes(q.type));
  if (!qs.length) throw new Error("No complete questions came back.");
  const wrong = await checkAnswers(qs, m);
  qs = qs.filter((_, i) => !wrong.has(i));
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

/** Does a fresh-numbers question hold up? Every {placeholder} has a number, and the formula works every time. */
export function recipeSane(q) {
  const rcp = q.data?.recipe || q.recipe;
  if (!rcp) return true;
  const vars = rcp.vars || {};
  const used = [...String(q.prompt || "").matchAll(/\{(\w+)\}/g)].map((x) => x[1]);
  if (used.some((v) => !(v in vars))) return false;
  if (!rcp.formula) return true;
  const seen = new Set();
  for (let i = 0; i < 8; i++) {
    const r = instantiate(rcp);
    if (!r || !Number.isFinite(r.answer) || Math.abs(r.answer) > 1e12) return false;
    seen.add(r.answer);
  }
  return Object.keys(vars).length === 0 || seen.size > 1 || Object.values(vars).every((s) => Array.isArray(s) && s.length === 1);
}

// A second, independent look at the answer keys: a different model works each question out itself with the text of
// the slide it cites, and lists any whose marked answer is wrong (or not the only right one). Also catches a question
// whose cited slide doesn't exist. Returns the positions to drop.
const CHECKABLE = new Set(["mcq", "multi", "tf", "match", "order", "error", "numeric", "steps", "work"]);
async function checkAnswers(qs, m) {
  const pages = Object.fromEntries((m.pages || []).map((p) => [p.n, String(p.text || "").trim()]));
  const drop = new Set();
  // a source that isn't there: the question points somewhere it can't have come from
  if (m.pageCount) qs.forEach((q, i) => { if (q.slide && (q.slide < 1 || q.slide > m.pageCount)) drop.add(i); });
  const sent = qs.map((q, i) => ({ q, i })).filter((x) => !drop.has(x.i) && CHECKABLE.has(x.q.type));
  if (!sent.length) return drop;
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
    if (q.type === "tf") o.marked_answer = d.answer ? "True" : "False";
    if (d.pairs) o.marked_pairs = d.pairs;
    if (q.type === "order") o.marked_order = d.steps;
    if (q.type === "work") { o.marked_answer = d.answer; o.rounded_to_decimals = d.decimals; o.marked_solution = (d.steps || []).map((s, i) => `${i + 1}. ${s.work}`).join("\n"); if (d.plan) o.marked_approach = d.plan.options?.[d.plan.answer]; }
    if (q.type === "error") { o.lines = d.lines; o.marked_wrong_line = (d.lines || [])[d.wrong]; o.fix = d.fix; }
    if (q.type === "numeric" && !d.recipe?.formula) o.marked_answer = d.answer;
    if (d.unit) o.unit = d.unit;
    if (q.type === "steps") o.marked_solution = d.example;
    const slide = q.slide && pages[q.slide];
    if (slide) o.lecture_slide = slide.slice(0, 1200);
    return o;
  };
  const text = `# Check these practice questions\n\nEach question below shows the answer its author marked as correct, and the text of the lecture slide it comes from when there is one. For each question, work it out yourself first (using the slide's own definitions and notation), then compare with the marked answer. List only the questions where the marked answer is wrong, or where more than one option is equally correct. Don't list a question just because it's hard, or because you'd word it differently.\n\nReply with ONLY this JSON (an empty list if they're all right): {"wrong":[{"n":3,"why":"<a few words>"}],"end":true}\n\n${sent.map((x, k) => `## Question ${k + 1}\n${JSON.stringify(show(x.q))}`).join("\n\n")}`;
  let reply;
  for (let attempt = 0; ; attempt++) {
    try { reply = (await generate([{ role: "user", parts: [{ text }] }], { kind: "check", json: true, strict: true })).text; break; }
    catch (e) { if (attempt >= 1 || (e instanceof GeminiError && e.kind === "limit")) throw e; }
  }
  const mm = String(reply).match(/\{[\s\S]*\}/);
  if (!mm) throw new Error("The answer check didn't come back.");
  const o = JSON.parse(mm[0]);
  for (const w of o.wrong || []) { const x = sent[Number(w.n) - 1]; if (x) drop.add(x.i); }
  return drop;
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
        await triageCourse(c, list, { settings: s, snippets: deps.snippets }).catch(() => 0);
        const stamps = await get("curateTriageAt", {}); stamps[c.id] = Date.now(); await chrome.storage.local.set({ curateTriageAt: stamps });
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
      if (lectureKind(l, mine, s.moduleKindOverride || {}, aiKinds) !== "lecture") continue;
      if (lectureTier(l, s.lectureTierOverride || {}, aiKinds) !== "priority") continue;
      if (!mine[l.key] && !autoReady(l, aiKinds)) continue;
      if (failed[l.key] && now - failed[l.key].at < 6 * 3600e3) continue;
      const t = Date.parse(l.date || "");
      const group = next && Number.isFinite(t) && t <= next && (!prev || t > prev) ? 1 : Number.isFinite(t) && now - t < 14 * 864e5 ? 2 : 3;
      rows.push({ c, l, group, t: Number.isFinite(t) ? t : 0, exam: group === 1 ? next : null });
    }
    rows.sort((a, b) => a.group - b.group || b.t - a.t);
    byCourse.push(rows);
  }
  // courses take turns within each group; a group whose exam is sooner goes first
  const out = [];
  for (const g of [1, 2, 3]) {
    const lanes = byCourse.map((rows) => rows.filter((r) => r.group === g)).filter((x) => x.length)
      .sort((a, b) => (a[0].exam || Infinity) - (b[0].exam || Infinity));
    for (let i = 0; lanes.some((x) => x[i]); i++) for (const lane of lanes) if (lane[i]) out.push(lane[i]);
  }
  return out.map((r, i) => ({ ...r, pri: r.group * 1e15 + i }));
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
      const keep = list.filter((j) => !(j.auto && j.kind === "checklist" && !want.has(j.key)));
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
export const curateKeys = { JOBS, STATUS, TIMES };
