import { log as devlog, logText, clearLog } from "./lib/devlog.js";
// Once (7.0): saved questions from earlier versions that today's checks would reject are removed, and math whose
// backslashes were doubled is repaired. No AI involved. Removals sync to other computers like any deletion.
async function cleanSavedQuestions() {
  const { questionsCleaned } = await chrome.storage.local.get("questionsCleaned");
  if (questionsCleaned >= 1) return;
  const all = (await allQuestions().catch(() => null));
  if (!all) return;
  const remove = [], fix = [], why = {};
  const same = (t) => String(t || "").toLowerCase().replace(/\{\w+\}/g, "#").replace(/[^a-z0-9#.]+/g, "");
  const seen = new Set();
  // most-practiced first, so of two copies the one with the student's history stays
  for (const q of [...all].sort((a, b) => (b.seen || 0) - (a.seen || 0) || (a.createdAt || 0) - (b.createdAt || 0))) {
    if (q.v !== 2 || q.source !== "ai") continue;
    const bad = storedProblem(q) || (q.lectureKey && seen.has(`${q.lectureKey}|${same(q.prompt)}`) ? "repeats a question" : null);
    if (bad) { remove.push(q.id); why[bad] = (why[bad] || 0) + 1; continue; }
    if (q.lectureKey) seen.add(`${q.lectureKey}|${same(q.prompt)}`);
    const was = { prompt: q.prompt, data: q.data, explanation: q.explanation, hint: q.hint };
    const now = undoubleTex(was);
    if (JSON.stringify(now) !== JSON.stringify(was)) fix.push({ ...q, ...now });
  }
  if (remove.length) await deleteQuestions(remove);
  if (fix.length) await putQuestions(fix);
  await chrome.storage.local.set({ questionsCleaned: 1 });
  devlog("cleanup", `saved questions checked: ${all.length}, removed ${remove.length}, repaired ${fix.length}`, why);
}
setTimeout(() => cleanSavedQuestions().catch((e) => devlog("cleanup", "failed", e)), 3000);

// anything that goes wrong unexpectedly ends up in the developer log
self.addEventListener("unhandledrejection", (e) => devlog("error", "unhandled", { error: String(e.reason?.message || e.reason), stack: String(e.reason?.stack || "").split("\n").slice(0, 4).join(" | ") }));
self.addEventListener("error", (e) => devlog("error", "uncaught", { error: e.message, at: `${e.filename}:${e.lineno}` }));
devlog("background", "started", { version: chrome.runtime.getManifest().version });
import { CanvasClient, stripHtml, hash } from "./lib/canvas.js";
import * as lib from "./lib/library.js";
import { allQuestions, deleteQuestions, putQuestions } from "./lib/quiz.js";
import { storedProblem, undoubleTex } from "./lib/qtypes.js";
// Loaded up front: a service worker can't import() on demand.
import * as filecache from "./lib/filecache.js";
import { generate as aiGenerate, getKey as aiKey, fileParts as aiFiles } from "./lib/gemini.js";
import * as curator from "./lib/curator.js";
import { formatOf, analyzeFile, markdownSlides } from "./lib/extract.js";
import { isLocked, isBlockedAssignment } from "./lib/safety.js";
import { openWork } from "./lib/packs.js";
import * as gcal from "./lib/gcal.js";
import * as hubApi from "./lib/jupyterhub.js";
import { isGitPullLink, nbToMarkdown, hubFromLink, jupyterHint, knownHubs, hubForCourse, nbCellsText, nbProblemText, notebookData, summarizeData, notebookDirs, prettyNotebook, hubDecks } from "./lib/jupyter.js";
import { connOn, migrateConn } from "./lib/conn.js";
import { timeSnippets, weekEvents, mondayOf, addDays, ymd, emptyWeek, classTimesPrompt, parseSchedule, mergeClasses, applyCanvasGroups, sectionSteps, freeStudy } from "./lib/schedule.js";
import { planDays, planInfo } from "./lib/planner.js";
import { download, waitForDownload } from "./lib/dl.js";
import { parseSyllabusWeights } from "./lib/grades.js";
import * as gs from "./lib/gradescope.js";
import { diffSnapshots, diffExams, addChanges } from "./lib/changes.js";
import * as focusTimer from "./lib/focus.js";
import * as searchLib from "./lib/search.js";
import { collectExams } from "./lib/exams.js";
import * as vids from "./lib/videos.js";
import * as gsync from "./lib/sync.js";
import { logError } from "./lib/errlog.js";
import { toolsIn } from "./lib/tools.js";
import { studyable } from "./lib/lecturekind.js";

// Keep CampusPilot's downloads in their "CampusPilot/…" folders. Without this, another downloads
// extension or the server's suggested name can override the path and files land loose in Downloads.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) { suggest(); return; }
  const key = "dl:" + item.url;
  chrome.storage.session.get(key).then((r) => {
    const filename = r[key];
    chrome.storage.session.remove(key);
    if (filename) suggest({ filename, conflictAction: "overwrite" }); else suggest();
  }).catch(() => suggest());
  return true; // we answer asynchronously
});

export const DEFAULT_SETTINGS = {
  canvasUrl: "", canvasToken: "",
  daysAhead: 14,
  // Canvas page enhancements
  dashTodo: true, cardBadges: true, darkMode: false, hideDone: true, lectureButtons: true,
  replaceTodo: true, replaceFeedback: true,
  onlyFavorites: true,  // only favorited courses (or dashboard courses when none are starred)
  // Accessibility
  textSize: "normal", highContrast: false, reduceMotion: false, readableFont: false,
  // JupyterHub
  // jupyterHubs: course id → that course's hub address ("none" = the course doesn't use Jupyter).
  // jupyterUrl is the older single-hub setting, still honored for courses that already had folders picked.
  jupyterUrl: "", jupyterHubs: {}, jupyterPullLinks: [], jupyterPullFirst: true,
  // Lecture library: courses synced automatically, and courses whose originals are also mirrored to Downloads
  libraryCourses: [], libraryMirror: [],
  moduleLayout: {}, masteryLevel: {}, // per course: Lectures-tab arrangement; what "mastered" means
  // Courses hidden from CampusPilot
  hiddenCourses: [],
  // Canvas look (see lib/look.js); empty = defaults
  look: null,
  // v5: your AI (any chat assistant, by copy and paste), quiz defaults, notebooks per course
  aiProvider: "",
  quizCount: 10, quizDifficulty: "mixed",
  jupyterCourseFolders: {},
  gradescopeMap: {},
  videoHost: "", videoFolderMap: {},
  videoSpeedOn: false, // Home › Video speed (every website)
  onboarded: false,
};

async function settings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

// JupyterHub: only hubs the student connected (for some course) may be opened.
async function checkHub(hub) {
  const s = await settings();
  if (!hub || !knownHubs(s).includes(hub)) throw new Error("Connect this course's JupyterHub first (on the course's Files page).");
  return hub;
}
// The student's own server on that hub, from the last check (checks again if needed).
async function serverFor(hub) {
  const { jupyterState = {} } = await chrome.storage.local.get("jupyterState");
  let st = jupyterState[hub];
  if (!st?.serverBase) {
    st = await hubApi.status(hub);
    if (!st.serverBase) throw new Error(st.state === "login" ? `Log in to ${new URL(hub).host} first.` : "Start your Jupyter server first.");
    jupyterState[hub] = { ...st, checked_at: Date.now() };
    await chrome.storage.local.set({ jupyterState });
  }
  return st.serverBase;
}

async function client() {
  const s = await settings();
  if (!s.canvasUrl) throw new Error("Add your Canvas address in Settings first.");
  return new CanvasClient({ baseUrl: s.canvasUrl, token: s.canvasToken });
}

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const progress = (p) => chrome.storage.session.set({ progress: p });

// ---------- Badge: number of things due in the next 48 hours ----------
async function updateBadge(snapshot) {
  const { focus } = await chrome.storage.local.get("focus");
  if (focus && (focus.phase === "focus" || focus.phase === "break")) return focusTimer.badge(focus); // the timer owns the badge while it runs
  const n = snapshot ? openWork(snapshot, { daysAhead: 2 }).length : 0;
  await chrome.action.setBadgeText({ text: n ? String(n) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#e0603d" });
}

// ---------- Downloads ----------
// Windows/macOS-safe single path segment (no slashes, no trailing dots/spaces, no reserved names).
// Rough size of a downloaded lecture recording (for the size warning only).
const VIDEO_BYTES_PER_MIN = 6e6;
let backupPlanCache = null;

// Lecture video files, when the video site offers downloads (instructors can turn that off; those are skipped).
async function downloadVideoFiles(list, onEach = () => {}) {
  const s = await settings();
  let done = 0, notAllowed = 0, failed = 0;
  await progress({ label: "Checking which videos can be downloaded" });
  const allowed = await vids.panoptoDownloadable(s.videoHost, list.map((v) => v.video_id)).catch(() => ({}));
  for (const [i, v] of list.entries()) {
    await progress({ label: `Lecture videos: ${v.title}`, done: i, total: list.length });
    onEach(i, list.length);
    const url = vids.podcastUrl(s.videoHost, v.video_id);
    if (!allowed[v.video_id]) { notAllowed++; continue; }
    try {
      const id = await download(url, `CampusPilot/${safeName(v.course)}/Lecture videos/${v.date ? v.date.slice(0, 10) + " " : ""}${safeName(v.title).slice(0, 80)}.mp4`, { conflictAction: "uniquify" });
      const st = await waitForDownload(id, 6 * 3600e3);
      if (st === "complete") done++; else failed++;
    } catch { failed++; }
  }
  await progress(null);
  return { done, notAllowed, failed, total: list.length };
}

// The student can remove a wrong exam date or add one CampusPilot missed.
function applyExamEdits(courseId, list, edits = {}) {
  const key = (e) => `${e.title}|${e.date.slice(0, 10)}`;
  const removed = new Set(edits.removed || []);
  return [...list.filter((e) => !removed.has(key(e))), ...(edits.added || []).map((e) => ({ ...e, source: "added by you", mine: true }))]
    .sort((a, b) => a.date.localeCompare(b.date));
}

// Does this Canvas course use Gradescope? (a Gradescope tab, Gradescope assignments, or a Gradescope link in modules)
async function courseUsesGradescope(courseId) {
  return !!(await gradescopeIn(courseId)).uses;
}
// How a Canvas course uses Gradescope: { uses, canvasLink } where canvasLink is the course menu's Gradescope item
// (an external tool). Following that link signs the student into exactly the right Gradescope course.
async function gradescopeIn(courseId) {
  const { snapshot } = await chrome.storage.local.get("snapshot");
  const course = snapshot?.courses.find((x) => x.id === courseId);
  const c = await client();
  const tabs = await c.optional(`/courses/${courseId}/tabs`, {}, { all: false }).catch(() => null);
  const tab = (tabs || []).find((t) => /gradescope/i.test(t.label || "") && !t.hidden);
  const canvasLink = tab ? new URL(tab.html_url || tab.full_url || "", c.baseUrl).href : null;
  if (canvasLink) return { uses: true, canvasLink };
  if ((course?.assignments || []).some((a) => /gradescope/i.test(a.kind_label || ""))) return { uses: true, canvasLink: null };
  const mods = await c.optional(`/courses/${courseId}/modules`, { "include[]": "items", per_page: 50 }).catch(() => null);
  const item = (mods || []).flatMap((m) => m.items || []).find((i) => /gradescope/i.test(`${i.title} ${i.external_url || ""} ${i.url || ""}`));
  return { uses: !!item, canvasLink: item?.type === "ExternalTool" && item.html_url ? item.html_url : null };
}
// Opens the course's Gradescope link from Canvas in a background tab and watches where it lands. Canvas signs the
// student in to their own Gradescope course, so the course is known exactly (no name matching, no separate login).
async function gradescopeFromCanvas(courseId, link) {
  const tab = await chrome.tabs.create({ url: link, active: false });
  const opened = new Set();
  try {
    // Gradescope may load in the tab itself, inside Canvas's tool frame, or in a new tab it opens: look in all three.
    const RE = /^https:\/\/www\.gradescope\.com\/courses\/(\d+)/;
    let gsId = null;
    for (let i = 0; i < 45 && !gsId; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const urls = [];
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t) break;
      urls.push(t.url || t.pendingUrl || "");
      const frames = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => location.href }).catch(() => []);
      urls.push(...frames.map((f) => f.result || ""));
      for (const k of await chrome.tabs.query({}).catch(() => [])) if (k.openerTabId === tab.id) { opened.add(k.id); urls.push(k.url || k.pendingUrl || ""); }
      gsId = urls.map((u) => (u.match(RE) || [])[1]).find(Boolean) || null;
    }
    if (!gsId) {
      // It stopped somewhere else (a Gradescope sign-in or account-link page): show it so the student can finish.
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      return { needsYou: true };
    }
    for (const id of [tab.id, ...opened]) chrome.tabs.remove(id).catch(() => {});
    const s = await settings();
    await actions.SAVE_SETTINGS({ gradescopeMap: { ...(s.gradescopeMap || {}), [courseId]: gsId } });
    await chrome.storage.session.remove("gsStatus");
    return { gsId };
  } catch (e) { chrome.tabs.remove(tab.id).catch(() => {}); throw e; }
}
// Which Gradescope course goes with a Canvas course: the student's pick, else a match by code or name.
async function gsLinkFor(courseId, gsCourses) {
  const s = await settings();
  const pick = s.gradescopeMap?.[courseId];
  if (pick === "none") return null;
  if (pick) return gsCourses.find((g) => g.id === pick) || { id: pick, short: "Gradescope course" };
  const { snapshot } = await chrome.storage.local.get("snapshot");
  const course = snapshot?.courses.find((x) => x.id === courseId);
  return course ? gs.matchCourse(course, gsCourses) : null;
}
// Jupyter notebook JSON → readable cells
function notebookText(raw) {
  try {
    const nb = JSON.parse(raw);
    return (nb.cells || []).map((c) => `${c.cell_type === "code" ? "[code]" : "[text]"}\n${[].concat(c.source || []).join("")}`).join("\n\n");
  } catch { return raw; }
}

// ---------- search index (built from what's already stored, plus module titles) ----------
let searchCache = null;
const moduleCache = {};
async function moduleItems(cl, courseId) {
  const m = moduleCache[courseId];
  if (m && Date.now() - m.at < 15 * 60e3) return m.list;
  const list = await cl.lectures(courseId).catch(() => m?.list || []);
  moduleCache[courseId] = { at: Date.now(), list };
  return list;
}
async function searchChunks() {
  if (searchCache && Date.now() - searchCache.at < 60e3) return searchCache;
  const s = await settings();
  const { snapshot, syllabusText = {}, exams = {} } = await chrome.storage.local.get(["snapshot", "syllabusText", "exams"]);
  const hidden = new Set(s.hiddenCourses || []);
  const courses = (snapshot?.courses || []).filter((c) => !hidden.has(c.id));
  const name = (id) => { const c = courses.find((x) => x.id === id); return c ? c.code || c.name : ""; };
  const list = [];
  let docs = 0;
  const cl = await client().catch(() => null);
  let unread = 0;
  for (const c of courses) {
    const cdocs = await lib.docsForCourse(c.id).catch(() => []);
    for (const d of cdocs) { docs++; list.push(...searchLib.docChunks(d, { course: c.code || c.name })); }
    // Module items CampusPilot hasn't read yet are still findable by title and module name.
    const items = cl ? await moduleItems(cl, c.id) : [];
    const have = new Set(cdocs.map((d) => d.key));
    for (const l of items) if (!have.has(l.doc_key)) { unread++; list.push({ kind: "Module", courseId: c.id, course: c.code || c.name, title: l.title, url: l.url, where: l.module, key: l.doc_key, text: `${l.title}\n${l.module}` }); }
  }
  const visible = { ...snapshot, courses, announcements: (snapshot?.announcements || []).filter((a) => !hidden.has(a.course_id)) };
  const syl = Object.fromEntries(Object.entries(syllabusText).filter(([id]) => !hidden.has(Number(id))));
  const examList = courses.flatMap((c) => (exams[c.id]?.list || []).map((e) => ({ ...e, courseId: c.id, course: c.code || c.name })));
  const questions = (await allQuestions().catch(() => [])).filter((q) => !hidden.has(q.courseId));
  list.push(...searchLib.otherChunks({ snapshot: visible, syllabus: syl, exams: examList, questions, courseName: name }));
  searchCache = { at: Date.now(), list, stats: { unread, docs, syllabi: Object.keys(syl).length, chunks: list.length, courses: courses.length } };
  return searchCache;
}

// ---------- focus timer helpers ----------
const restoreBadge = async () => updateBadge((await chrome.storage.local.get("snapshot")).snapshot);
const tickAlarm = (on) => on ? chrome.alarms.create("focus-tick", { periodInMinutes: 1 }) : chrome.alarms.clear("focus-tick");
async function focusNotify(note) {
  if (!note) return;
  if ((await settings()).focusNotify === false || !(await chrome.permissions.contains({ permissions: ["notifications"] }).catch(() => false))) return;
  chrome.notifications.create(`sp-focus-${Date.now()}`, { type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title: note.title, message: note.message, priority: 2, requireInteraction: false }).catch?.(() => {});
}

// ---------- change alerts ----------
async function recordChanges(fresh) {
  if (!fresh?.length) return;
  const { changes = [] } = await chrome.storage.local.get("changes");
  await chrome.storage.local.set({ changes: addChanges(changes, fresh) });
  const s = await settings();
  if (s.alertsNotify === false || !(await chrome.permissions.contains({ permissions: ["notifications"] }).catch(() => false))) return;
  const important = fresh.filter((c) => c.important || (s.alertsGrades && /grade/.test(c.kind)));
  if (!important.length) return;
  const one = important[0];
  chrome.notifications.create(`sp-change-${Date.now()}`, {
    type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), priority: 1,
    title: important.length === 1 ? `${one.course}: ${one.title}` : `${important.length} changes in your courses`,
    message: important.length === 1 ? one.detail : important.slice(0, 3).map((c) => `${c.course}: ${c.title} (${c.detail})`).join("\n"),
  }).catch?.(() => {});
}

// What's been turned in on Gradescope, per Canvas course, so "Overdue" isn't shown for work that was handed in there.
async function rememberTurnedIn(courseId, list) {
  const { gsSubmitted = {}, snapshot } = await chrome.storage.local.get(["gsSubmitted", "snapshot"]);
  const items = gs.gsItems(list);
  const pairs = await pairWithGemma(courseId, snapshot, items, list).catch(() => gsSubmitted[courseId]?.pairs || {});
  gsSubmitted[courseId] = { at: Date.now(), keys: gs.turnedIn(list), open: gs.notTurnedIn(list), items, pairs };
  await chrome.storage.local.set({ gsSubmitted });
  if (snapshot) { gs.applyTurnedIn(snapshot, gsSubmitted); gs.applyMarked(snapshot, (await settings()).doneItems); await chrome.storage.local.set({ snapshot }); await updateBadge(snapshot); }
}
// Canvas assignments the name and due-time rules couldn't match to a Gradescope assignment: Gemma pairs them (only
// assignment names and due dates are sent). Asked once per assignment; the answers are kept with the course's check.
async function pairWithGemma(courseId, snapshot, items, list) {
  const { gsSubmitted = {}, gsPairAsked = {} } = await chrome.storage.local.get(["gsSubmitted", "gsPairAsked"]);
  const pairs = { ...(gsSubmitted[courseId]?.pairs || {}) };
  const s = await settings();
  // (Used to need the built-in key to be picked over an AI website; without it these assignments stayed on the list.)
  if (!(await aiKey())?.key) return pairs;
  const c = snapshot?.courses.find((x) => x.id === courseId);
  const asked = new Set(gsPairAsked[courseId] || []);
  const todo = (c?.assignments || []).filter((a) => !a.submitted && /gradescope/i.test(a.kind_label || "") && !pairs[a.id] && !asked.has(a.id) && !gs.matchItem(a, items));
  if (!todo.length || !items.length) return pairs;
  const gsList = list.map((g, i) => ({ i, name: g.name, due: g.due || null }));
  const text = `Match each Canvas assignment to the Gradescope assignment that is the same piece of work, or null if none is. Names are often written differently ("Week 7 problems" vs "Problem Set 7"); due dates usually match. Never pair different numbers (HW 3 is not HW 30).\n\nCanvas assignments:\n${todo.map((a) => JSON.stringify({ id: a.id, name: a.name, due: a.due_at })).join("\n")}\n\nGradescope assignments:\n${gsList.map((g) => JSON.stringify(g)).join("\n")}\n\nReply with ONLY this JSON: {"pairs":[{"canvas":<id>,"gradescope":<i or null>}]}`;
  const reply = (await aiGenerate([{ role: "user", parts: [{ text }] }], { kind: "small", json: true, strict: true })).text;
  const o = JSON.parse((reply.match(/\{[\s\S]*\}/) || ["{}"])[0]);
  for (const p of o.pairs || []) {
    const a = todo.find((x) => String(x.id) === String(p.canvas));
    const g = Number.isInteger(p.gradescope) ? list[p.gradescope] : null;
    if (a && g) pairs[a.id] = gs.gsItems([g])[0].k;
  }
  gsPairAsked[courseId] = [...asked, ...todo.map((a) => a.id)].slice(-400);
  await chrome.storage.local.set({ gsPairAsked });
  return pairs;
}
// Is work on the to-do list already turned in on Gradescope? Checked for every course with Gradescope on: every
// 15 minutes while anything is open, right after you submit (see the Gradescope tab watcher), and when the panel opens.
// Every check is written down (gsLastCheck) so Settings › Connections can say exactly what happened.
async function checkTurnedIn({ force = false, linkFromCanvas = false } = {}) {
  const note = (o) => chrome.storage.local.set({ gsLastCheck: { at: Date.now(), ...o } });
  const { snapshot, gsCheckAt = 0 } = await chrome.storage.local.get(["snapshot", "gsCheckAt"]);
  if (!snapshot) return;
  const s = await settings();
  const on = snapshot.courses.filter((c) => connOn(s, "gradescope", c.id) && (s.gradescopeMap || {})[c.id] !== "none");
  if (!on.length) return note({ state: "off" });
  if (!(await gs.hasGsPermission())) return note({ state: "permission" });
  const age = (a) => (a.due_at ? Date.now() - Date.parse(a.due_at) : 0);
  const open = (a) => !a.submitted && age(a) < 21 * 864e5 && age(a) > -21 * 864e5;
  const ids = on.filter((c) => c.assignments.some(open)).map((c) => c.id);
  if (!force && Date.now() - gsCheckAt < 15 * 60e3) return;
  if (force && !linkFromCanvas && Date.now() - gsCheckAt < 60e3) return; // the panel asking twice in a row
  await chrome.storage.local.set({ gsCheckAt: Date.now() });
  if (!ids.length) return note({ state: "ok", courses: [] });
  const st = await gs.status().catch((e) => ({ state: "error", error: e.message }));
  if (st?.state === "login") return note({ state: "login" });
  if (st?.state !== "ok") return note({ state: "error", error: st?.error || "Couldn't reach Gradescope." });
  const report = [];
  for (const id of ids) {
    const c = snapshot.courses.find((x) => x.id === id);
    let link = await gsLinkFor(id, st.courses);
    // Not matched by name: follow the course's own Gradescope link in its Canvas menu once (when you asked to check).
    if (!link && linkFromCanvas) {
      const { canvasLink } = await gradescopeIn(id).catch(() => ({}));
      const r = canvasLink ? await gradescopeFromCanvas(id, canvasLink).catch(() => null) : null;
      if (r?.gsId) link = { id: r.gsId, short: "" };
    }
    if (!link) { report.push({ courseId: id, course: c?.code || c?.name, linked: false }); continue; }
    try {
      const list = await gs.assignments(link.id);
      await rememberTurnedIn(id, list.assignments);
      const { snapshot: after } = await chrome.storage.local.get("snapshot");
      const cc = after?.courses.find((x) => x.id === id);
      const still = (cc?.assignments || []).filter((a) => open(a) && !a.submitted);
      const items = gs.gsItems(list.assignments);
      report.push({ courseId: id, course: c?.code || c?.name, gsName: link.short || link.name || "", linked: true, found: list.assignments.length,
        turnedIn: items.filter((x) => x.done).length, unmatched: still.filter((a) => !gs.matchItem(a, items)).map((a) => a.name).slice(0, 6) });
    } catch (e) { report.push({ courseId: id, course: c?.code || c?.name, linked: true, error: e.message }); }
  }
  await note({ state: "ok", courses: report });
}

// Does this course use Jupyter? Looks everywhere a course mentions it: its Canvas menu (a "JupyterHub" or "DataHub"
// tab, often next to Gradescope or Grades), modules, assignments, the syllabus, the front page, the course's
// pages and announcements. Collects every hub address it sees, most-linked first.
async function jupyterScan(courseId) {
  const c = await client();
  const hubs = new Map();
  let found = false;
  const see = (url, text = "") => {
    const h = jupyterHint(url, text);
    if (h === null) return;
    found = true;
    if (h) hubs.set(h, (hubs.get(h) || 0) + 1);
  };
  const scanHtml = (html) => {
    const s = String(html || "");
    for (const m of s.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) see(m[1].replace(/&amp;/g, "&"), m[2].replace(/<[^>]+>/g, " "));
    const plain = s.replace(/<[^>]+>/g, " ");
    if (/jupyter\s*hub|jupyterhub|datahub|jupyter notebook/i.test(plain)) found = true;
    // "To sync content: https://tinyurl.com/…": a short link to a notebook sync link
    if (/\bsync\b[^.]{0,40}(tinyurl\.com|bit\.ly|tiny\.cc|rb\.gy|is\.gd|t\.ly)\//i.test(plain) || /(tinyurl\.com|bit\.ly|tiny\.cc)\/[^\s"]*(sync|lab|hub|jupyter|nb)/i.test(s)) found = true;
  };
  const [tabs, mods, asg, course, front, pages, news] = await Promise.all([
    c.optional(`/courses/${courseId}/tabs`, {}, { all: false }).catch(() => null),
    c.modules(courseId).catch(() => null),
    c.assignments(courseId).catch(() => []),
    c.optional(`/courses/${courseId}`, { "include[]": "syllabus_body" }, { all: false }).catch(() => null),
    c.optional(`/courses/${courseId}/front_page`, {}, { all: false }).catch(() => null),
    c.optional(`/courses/${courseId}/pages`, { per_page: 50, "include[]": "body" }, { all: false }).catch(() => null),
    c.announcements([courseId], 120).catch(() => []),
  ]);
  let canvasLink = null; // a Canvas menu tab or module item that launches the hub (the address shows only once opened)
  // Only an external tool in the course menu: Canvas has its own "Notebook" tab (the student's notes on pages), which
  // has nothing to do with Jupyter, so a tab counts only when it's an external tool named for Jupyter or a data hub.
  for (const tb of tabs || []) {
    if (tb.hidden || tb.type !== "external" || /^notebook$/i.test(tb.id || "")) continue;
    if (/jupyter|datahub|data\s*hub/i.test(tb.label || "")) { found = true; canvasLink ||= tb.html_url ? new URL(tb.html_url, c.baseUrl).href : null; }
  }
  for (const m of mods || []) for (const i of m.items || []) {
    if (i.external_url) see(i.external_url, i.title || "");
    if (i.type === "ExternalTool" && /jupyter|datahub/i.test(i.title || "") && i.html_url) { found = true; canvasLink ||= i.html_url; }
    if (/jupyter|datahub|\.ipynb\b/i.test(i.title || "")) found = true;
  }
  for (const a of asg || []) { if (!isBlockedAssignment(a)) scanHtml(a.description); }
  scanHtml(course?.syllabus_body); scanHtml(front?.body);
  for (const pg of pages || []) { scanHtml(pg.body); if (/jupyter|datahub/i.test(pg.title || "")) found = true; }
  for (const a of news || []) scanHtml(a.message);
  return { found, canvasLink, hubs: [...hubs].sort((a, b) => b[1] - a[1]).map(([hub, links]) => ({ hub, links })) };
}
// The course's JupyterHub link in Canvas (a menu tab or a module item) opened in a background tab: wherever it lands
// is the hub. Like Gradescope's, so no address needs typing.
async function hubFromCanvas(link) {
  const tab = await chrome.tabs.create({ url: link, active: false });
  const opened = new Set();
  try {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const urls = [];
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t) break;
      urls.push(t.url || t.pendingUrl || "");
      const frames = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => location.href }).catch(() => []);
      urls.push(...frames.map((f) => f.result || ""));
      for (const k of await chrome.tabs.query({}).catch(() => [])) if (k.openerTabId === tab.id) { opened.add(k.id); urls.push(k.url || k.pendingUrl || ""); }
      const hub = urls.map((u) => hubFromLink(u)).find(Boolean);
      if (hub) return { hub };
    }
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    return { needsYou: true };
  } finally { for (const id of opened) chrome.tabs.remove(id).catch(() => {}); }
}

// Which courses use Gradescope or Jupyter notebooks? Each course is looked at when it first appears and then once a
// week: Gradescope in its Canvas menu, modules or assignments; Jupyter links in its modules and assignment pages (or
// a hub already set up for it). Found = on for that course (unless the student unticked it); not found = off.
const SCAN_V = 5; // raise when the way courses are looked at changes, so every course is looked at again
let scanning = null;
function scanConnections(opts) { return (scanning ||= scanConnectionsNow(opts).finally(() => { scanning = null; })); }
async function scanConnectionsNow({ force = false } = {}) {
  const { snapshot, connScan = {} } = await chrome.storage.local.get(["snapshot", "connScan"]);
  if (!snapshot?.courses?.length) return;
  const s = await settings();
  if (!s.canvasUrl) return;
  const c = await client();
  const WEEK = 7 * 864e5;
  let changed = false;
  for (const course of snapshot.courses) {
    const prev = connScan[course.id];
    if (!force && prev && prev.v === SCAN_V && Date.now() - prev.at < WEEK) continue;
    const map = s.gradescopeMap?.[course.id];
    let gsFound = !!(map && map !== "none") || course.assignments.some((a) => /gradescope/i.test(a.kind_label || ""));
    if (!gsFound && map !== "none") gsFound = !!(await gradescopeIn(course.id).catch(() => ({})))?.uses;
    let jupFound = !!hubForCourse(s, course.id) || ((s.jupyterCourseFolders || {})[course.id] || []).length > 0;
    if (!jupFound) jupFound = !!(await jupyterScan(course.id).catch(() => null))?.found;
    // Every outside tool the course links to (its menu and modules), for "Your courses also use…" on Home.
    let tools = [];
    try {
      const tabs = await c.optional(`/courses/${course.id}/tabs`, {}, { all: false }).catch(() => null);
      const mods = await c.optional(`/courses/${course.id}/modules`, { "include[]": "items", per_page: 50 }).catch(() => null);
      const texts = [...(tabs || []).filter((t) => t.type === "external" && !t.hidden).map((t) => `${t.label} ${t.html_url || ""}`),
        ...(mods || []).flatMap((m) => m.items || []).filter((i) => i.type === "ExternalUrl" || i.type === "ExternalTool").map((i) => `${i.title} ${i.external_url || ""}`)];
      tools = toolsIn(texts);
    } catch { /* next scan */ }
    connScan[course.id] = { v: SCAN_V, at: Date.now(), gradescope: gsFound, jupyter: jupFound, tools };
    changed = true;
  }
  if (!changed && s.connFound) return;
  await chrome.storage.local.set({ connScan });
  const ids = (kind) => snapshot.courses.filter((x) => connScan[x.id]?.[kind]).map((x) => x.id);
  await actions.SAVE_SETTINGS({ connFound: { gradescope: ids("gradescope"), jupyter: ids("jupyter") } });
}

// For backups: Canvas courses that have a Gradescope course, if Gradescope is connected and logged in.
async function gsLinkedCourses(courseIds) {
  if (!(await gs.hasGsPermission())) return [];
  { const s0 = await settings(); courseIds = courseIds.filter((id) => connOn(s0, "gradescope", id)); }
  const st = await gs.status().catch(() => null);
  const picks = (await settings()).gradescopeMap || {};
  if (st?.state !== "ok") return courseIds.filter((id) => picks[id] && picks[id] !== "none").map((id) => ({ courseId: id, gsId: picks[id] }));
  const out = [];
  for (const id of courseIds) { const l = await gsLinkFor(id, st.courses); if (l) out.push({ courseId: id, gsId: l.id }); }
  return out;
}

// The course's JupyterHub files (the folders picked for it), from the last scan of its hub.
async function hubFilesFor(courseIds) {
  const s = await settings();
  const { jupyterScans = {} } = await chrome.storage.local.get("jupyterScans");
  const out = [];
  for (const id of courseIds) {
    if (!connOn(s, "jupyter", id)) continue;
    const hub = hubForCourse(s, id);
    const folders = (s.jupyterCourseFolders || {})[id] || [];
    if (!hub || hub === "none" || !folders.length) continue;
    const files = (jupyterScans[hub]?.files || []).filter((f) => folders.some((t) => f.path === t || f.path.startsWith(t + "/")) && !/\.ipynb_checkpoints\//.test(f.path));
    if (files.length) out.push({ courseId: id, hub, files });
  }
  return out;
}

const safeName = (s) => {
  let n = String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim().replace(/[. ]+$/g, "").slice(0, 100);
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = "_" + n;
  return n || "file";
};

// Remembers what was downloaded (by Canvas file id / Jupyter path + version) so repeat runs
// only fetch new or changed files. A file you deleted from Downloads is fetched again.
async function downloadAll(files, label, { onlyNew = true } = {}) {
  const { downloadIndex = {} } = await chrome.storage.local.get("downloadIndex");
  let done = 0, failed = 0, skipped = 0, i = 0;
  for (const f of files) {
    i++;
    const path = ["CampusPilot", safeName(f.course), ...String(f.folder || "").split("/").filter(Boolean).map(safeName), safeName(f.name)].join("/");
    const prev = f.key ? downloadIndex[f.key] : null;
    if (onlyNew && prev && prev.version === f.version && prev.path === path && await stillOnDisk(prev.id)) {
      skipped++;
    } else {
      try {
        const id = await download(f.url, path);
        if (f.key) downloadIndex[f.key] = { version: f.version, path, id, at: Date.now() };
        done++;
      } catch { failed++; }
    }
    if (i % 10 === 0 || i === files.length) await progress({ label, done: i, total: files.length });
  }
  await chrome.storage.local.set({ downloadIndex });
  return { done, skipped, failed };
}

async function stillOnDisk(downloadId) {
  if (downloadId == null) return false;
  const [item] = await chrome.downloads.search({ id: downloadId }).catch(() => []);
  return !!(item && item.exists && item.state !== "interrupted");
}


// ---------- Lecture library ----------
async function ensureOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (ctx.length) return;
  await chrome.offscreen.createDocument({
    url: "offscreen/offscreen.html", reasons: ["DOM_PARSER"],
    justification: "Read text, diagrams and handwritten pages from lecture PDFs and slides",
  }).catch((e) => { if (!/single offscreen|already/i.test(e.message)) throw e; });
}

async function readFileRemote(file) {
  await ensureOffscreen();
  const extract = () => chrome.runtime.sendMessage({ target: "offscreen", type: "EXTRACT", payload: { url: file.url, name: file.name, mime: file.type, id: file.id } });
  // Not on this computer yet: the copy in the student's Google Drive app folder comes first (a new computer reads its
  // lectures from there without Canvas's file storage); Canvas only for files Drive doesn't have.
  let fromDrive = false;
  if (!(await filecache.hasFile(file).catch(() => false))) fromDrive = !!(await gsync.restoreFile(file).catch(() => null));
  const t0 = Date.now();
  let r = await extract();
  devlog("files", `read ${file.name}`, { from: fromDrive ? "Drive copy" : "this computer or Canvas", ok: !!r?.ok, error: r?.ok ? null : r?.error || null, ms: Date.now() - t0, kb: Math.round((file.size || 0) / 1024),
    pages: r?.data?.pageCount ?? null, chars: r?.ok ? String(r.data?.text || "").length : null, scanned: r?.data?.scanned ?? null, visual: r?.data?.visual ?? null });
  // Canvas wouldn't hand it over: get it back from Google Drive (sync), then read the saved copy.
  if (!r?.ok && !fromDrive && await gsync.restoreFile(file).catch(() => null)) r = await extract();
  if (!r?.ok) throw new Error(r?.error || "couldn't read the file");
  driveBackupSoon();
  return r.data;
}
async function canvasTab() {
  const tabs = await chrome.tabs.query({ url: ["https://*.instructure.com/*"] }).catch(() => []);
  if (!tabs.length) return null;
  const [win] = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).then((w) => [w]).catch(() => [null]);
  return tabs.find((t) => t.active && t.windowId === win?.id) || tabs.find((t) => t.active) || tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}
// Saved lecture files go to the Google Drive app folder a little after they're saved (sync on only).
let driveTimer = null;
function driveBackupSoon(ms = 60e3) {
  clearTimeout(driveTimer);
  driveTimer = setTimeout(() => gsync.backupFiles({ max: 15 }).then((r) => { if (r?.more) driveBackupSoon(120e3); }).catch(() => {}), ms);
}

const fileMeta = (f) => ({ id: f.id, name: f.display_name, url: f.url, size: f.size, type: f["content-type"] || "" });
const docKey = (courseId, l) => l.doc_key || (l.type === "Page" ? `${courseId}:P:${l.page_url}` : l.type === "Video" ? `${courseId}:V:${l.video_id}` : `${courseId}:F:${l.file_id}`);


// ---------- JupyterHub notebooks as lectures ----------
const pathKey = (p) => { let h = 2166136261; for (let i = 0; i < p.length; i++) { h ^= p.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
/** The course's notebooks, from the last look at its hub. */
async function hubLectures(courseId) {
  const s = await settings();
  if (!connOn(s, "jupyter", courseId)) return [];
  const hub = hubForCourse(s, courseId);
  const folders = (s.jupyterCourseFolders || {})[courseId] || [];
  if (!hub || hub === "none" || !folders.length) return [];
  const { jupyterScans = {} } = await chrome.storage.local.get("jupyterScans");
  const files = jupyterScans[hub]?.files || [];
  const dirs = notebookDirs(files, folders, (s.jupyterKinds || {})[courseId] || {});
  const out = [];
  let i = 0;
  // Every notebook in the course's folders, in one "JupyterHub" folder in Lectures. Ones in lecture folders count as
  // lectures (they can get study sets by themselves); homework notebooks are listed too, as homework.
  for (const [dir, g] of Object.entries(dirs)) {
    for (const f of g.notebooks.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))) {
      const key = `${courseId}:J:${pathKey(f.path)}`;
      out.push({ key, doc_key: key, course_id: courseId, title: prettyNotebook(f.path), module: "JupyterHub", module_id: "jhub", module_index: 100000,
        position: i++, type: "Notebook", is_lecture: g.kind === "lecture", nb_kind: g.kind, hub, path: f.path, date: f.last_modified || null, url: `${hub}/hub/user-redirect/lab/tree/${f.path.split("/").map(encodeURIComponent).join("/")}` });
    }
  }
  // Slides and documents (Quarto, R Markdown, Markdown, HTML, PDF, PowerPoint, Word): one per lecture folder, read
  // from its source and opened as its rendered page. Data and figure folders never show up here.
  const enc = (p) => p.split("/").map(encodeURIComponent).join("/");
  for (const d of hubDecks(files, folders, (s.jupyterKinds || {})[courseId] || {})) {
    const key = `${courseId}:J:${pathKey(d.source.path)}`;
    out.push({ key, doc_key: key, course_id: courseId, title: d.title, module: "JupyterHub", module_id: "jhub", module_index: 100000,
      position: i++, type: "HubFile", is_lecture: d.kind === "lecture", nb_kind: d.kind, hub, path: d.source.path, view_path: d.view.path, file_name: d.source.path.split("/").pop(),
      size: d.size, date: d.date, url: /\.html?$/i.test(d.view.path) || /\.pdf$/i.test(d.view.path) ? `${hub}/hub/user-redirect/files/${enc(d.view.path)}` : `${hub}/hub/user-redirect/lab/tree/${enc(d.view.path)}` });
  }
  // lectures first, then homework and labs, then extra material; in folder order inside each
  const rank = { lecture: 0, assignment: 1, additional: 2 };
  out.sort((a, b) => (rank[a.nb_kind] ?? 1) - (rank[b.nb_kind] ?? 1) || a.path.localeCompare(b.path, undefined, { numeric: true }));
  out.forEach((l, k) => (l.position = k));
  return out;
}

// Files the student added to a course themselves (Lectures › "Content missing? Add it yourself"): the file is in the
// file store (and backed up to Drive with the others); the list is in myUploads, which syncs.
async function uploadLectures(courseId) {
  const { myUploads = {} } = await chrome.storage.local.get("myUploads");
  return (myUploads[courseId]?.items || []).map((u, i) => ({ key: `${courseId}:U:${u.id}`, doc_key: `${courseId}:U:${u.id}`, course_id: courseId, title: u.title, module: "Added by you", module_id: "mine",
    module_index: 100001, position: i, type: "Upload", is_lecture: u.kind !== "other", nb_kind: u.kind || "lecture", upload_id: u.id, file_name: u.name, file_type: u.type, size: u.size, date: u.date, url: null }));
}
async function ensureUpload(courseId, l, existing) {
  const file = { id: `up:${l.upload_id}`, url: `upload:${l.upload_id}`, name: l.file_name, type: l.file_type || "", size: l.size || 0 };
  const version = `${l.upload_id}|${l.size || 0}`;
  if (existing?.version === version && !existing.analysis?.error) return existing;
  let analysis;
  try { analysis = await readFileRemote(file); } catch (e) { analysis = { error: /download failed|fetch/i.test(e.message) ? "This file isn't on this computer and isn't in your Drive backup yet. Add it again." : e.message }; }
  const doc = { key: docKey(courseId, l), course_id: courseId, kind: "file", title: l.title, module: l.module, version, format: formatOf(file.name, file.type), file,
    analysis, visual: analysis.error ? true : !!analysis.visual, url: null, upload: true };
  await lib.putDoc(doc);
  return doc;
}

// A lecture written as slides on the hub (Quarto, Markdown, HTML): its slides, and the pictures they show from the
// lecture's figures folder. A PDF, PowerPoint or Word file is saved like a Canvas file (and attached the same way).
async function ensureHubFile(courseId, l, existing) {
  const hub = await checkHub(l.hub);
  const version = `${l.date || ""}|${l.path}`;
  if (existing?.version === version && (existing.text || existing.analysis?.text)) return existing;
  const server = await serverFor(hub);
  const key = docKey(courseId, l), name = l.path.split("/").pop();
  if (/\.(pdf|pptx|docx)$/i.test(name)) {
    const id = `hub:${pathKey(`${hub}|${l.path}`)}`, url = `hubfile:${hub}/${l.path}`;
    const type = /\.pdf$/i.test(name) ? "application/pdf" : /\.pptx$/i.test(name) ? "application/vnd.openxmlformats-officedocument.presentationml.presentation" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    if (!existing || existing.version !== version) await filecache.putFile({ id, url, name }, await hubApi.readBytes(hub, server, l.path), { name, type });
    let analysis;
    try { analysis = await readFileRemote({ id, url, name, type }); } catch (e) { analysis = { error: e.message }; }
    const doc = { key, course_id: courseId, kind: "file", title: l.title, module: l.module, version, format: formatOf(name, type), file: { id, url, name, size: l.size || 0, type },
      analysis, visual: analysis.error ? true : !!analysis.visual, url: l.url, hub, path: l.path };
    await lib.putDoc(doc);
    return doc;
  }
  const [r] = await hubApi.readFiles(hub, server, [l.path], 30e6);
  if (!r || r.skipped || typeof r.content !== "string") throw new Error(`Couldn't read ${l.path} on JupyterHub${r?.skipped ? ` (${r.skipped})` : ""}.`);
  const analysis = await analyzeFile(new TextEncoder().encode(r.content).buffer, { name, mime: "" });
  // pictures the slides show (figures/plot.png), read from the hub: at most 12, 6 MB in all
  const figures = [];
  if (/\.(qmd|rmd|md|markdown)$/i.test(name)) {
    const dir = l.path.includes("/") ? l.path.slice(0, l.path.lastIndexOf("/")) : "";
    const resolve = (p) => { const parts = (dir ? dir.split("/") : []); for (const seg of p.replace(/^\.\//, "").split("/")) { if (seg === "..") parts.pop(); else if (seg && seg !== ".") parts.push(seg); } return parts.join("/"); };
    const wanted = [];
    markdownSlides(r.content).pages.forEach((p) => p.imageFiles.forEach((src) => { if (/\.(png|jpe?g|gif|webp)$/i.test(src) && !wanted.some((w) => w.src === src)) wanted.push({ src, slide: p.n }); }));
    let bytes = 0;
    for (const w of wanted.slice(0, 12)) {
      try {
        const buf = await hubApi.readBytes(hub, server, resolve(w.src), 3e6);
        if (bytes + buf.byteLength > 6e6) break;
        bytes += buf.byteLength;
        const u8 = new Uint8Array(buf); let bin = ""; for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        const ext = w.src.split(".").pop().toLowerCase(), mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
        figures.push({ name: `${l.title} - slide ${w.slide} - ${w.src.split("/").pop()}`, url: `data:${mime};base64,${btoa(bin)}`, size: buf.byteLength });
      } catch { /* a missing picture doesn't stop the lecture */ }
    }
  }
  const doc = { key, course_id: courseId, kind: "deck", title: l.title, module: l.module, version, text: analysis.text || "", slides: analysis.pageCount || 0,
    unit: (analysis.unit || "Slide").toLowerCase(), figures, url: l.url, hub, path: l.path, visual: figures.length > 0 || !!analysis.visual, analysis: { pageCount: analysis.pageCount, unit: analysis.unit } };
  await lib.putDoc(doc);
  return doc;
}
/** Homework notebooks (folders sorted as assignments): problem text and data descriptions, for the study plan. */
async function hubHomework(courseId) {
  const s = await settings();
  if (!connOn(s, "jupyter", courseId)) return {};
  const hub = hubForCourse(s, courseId);
  const folders = (s.jupyterCourseFolders || {})[courseId] || [];
  if (!hub || hub === "none" || !folders.length) return { hub: null, notebooks: [], files: [] };
  const { jupyterScans = {} } = await chrome.storage.local.get("jupyterScans");
  const files = jupyterScans[hub]?.files || [];
  const dirs = notebookDirs(files, folders, (s.jupyterKinds || {})[courseId] || {});
  return { hub, files, notebooks: Object.values(dirs).filter((g) => g.kind === "assignment").flatMap((g) => g.notebooks) };
}
// Reads a lecture notebook: its cells (numbered like slides), plots as attachable figures, and a short description
// of each data file it uses (columns, types, first rows), read with the student's own hub login.
async function ensureNotebook(courseId, l, existing) {
  const hub = await checkHub(l.hub);
  if (existing?.version === (l.date || "") && existing.text) return existing;
  const server = await serverFor(hub);
  const [r] = await hubApi.readFiles(hub, server, [l.path]);
  if (!r || r.skipped || !r.notebook) throw new Error(`Couldn't read ${l.path} on JupyterHub${r?.skipped ? ` (${r.skipped})` : ""}.`);
  const figures = [];
  const base = l.path.split("/").pop().replace(/\.ipynb$/i, "");
  let figBytes = 0;
  const figure = (cell, k, mime, data) => {
    if (figures.length >= 12 || figBytes + data.length > 6e6) return null;
    const name = `${base} - cell ${cell}${k > 1 ? `.${k}` : ""}.${mime === "image/png" ? "png" : "jpg"}`;
    figures.push({ name, url: `data:${mime};base64,${data.replace(/\s+/g, "")}`, size: Math.round(data.length * 0.75) });
    figBytes += data.length;
    return name;
  };
  const { text, cells } = nbCellsText(r.content, { figure });
  const { jupyterScans = {} } = await chrome.storage.local.get("jupyterScans");
  const data = notebookData(r.content, l.path, jupyterScans[hub]?.files || []);
  const heads = await hubApi.readHeads(hub, server, data.filter((f) => /\.(csv|tsv|txt|json|geojson)$/i.test(f.path)).map((f) => f.path)).catch(() => ({}));
  const dataText = data.map((f) => summarizeData(f, heads[f.path] || "")).join("\n\n");
  const doc = { key: docKey(courseId, l), course_id: courseId, kind: "notebook", title: l.title, module: l.module, version: l.date || r.last_modified || "",
    text: text + (dataText ? `\n\n--- Data files used ---\n${dataText}` : ""), cells, figures, url: l.url, hub, path: l.path, visual: figures.length > 0 };
  await lib.putDoc(doc);
  return doc;
}

// Transcripts for videos inside a Canvas page: Canvas's own media captions, and Panopto embeds (if connected).
async function pageVideoText(c, body) {
  const parts = [];
  const { mediaIds, attachmentIds } = vids.canvasMediaIn(body);
  const tracks = async (path) => {
    const list = await c.optional(path, { "include[]": "content" }, { all: false }).catch(() => null);
    const t = (list || []).find((x) => /^en/i.test(x.locale || "")) || (list || [])[0];
    return t?.content ? vids.captionsToText(t.content) : "";
  };
  for (const id of mediaIds) { const t = await tracks(`/media_objects/${id}/media_tracks`); if (t) parts.push(t); }
  for (const id of attachmentIds) { const t = await tracks(`/media_attachments/${id}/media_tracks`); if (t) parts.push(t); }
  const pano = vids.panoptoLinksIn(body);
  const s = await settings();
  const hosts = [...new Set(pano.map((p) => p.host))].filter((h) => h === s.videoHost);
  for (const host of hosts) {
    const caps = await vids.panoptoCaptions(host, pano.filter((p) => p.host === host).map((p) => p.id).slice(0, 5)).catch(() => ({}));
    for (const raw of Object.values(caps)) if (raw) parts.push(vids.captionsToText(raw));
  }
  return parts.length ? `\n\n[Video transcript]\n${parts.join("\n\n[Next video]\n")}` : "";
}

// Reads one lecture into the library if it's new or changed; returns the doc (with fresh download links).
async function ensureLecture(c, courseId, l) {
  const key = docKey(courseId, l);
  const existing = await lib.getDoc(key);

  if (l.type === "Notebook") return ensureNotebook(courseId, l, existing);
  if (l.type === "HubFile") return ensureHubFile(courseId, l, existing);
  if (l.type === "Upload") return ensureUpload(courseId, l, existing);
  if (l.type === "Video") {
    if (existing?.text) return existing;
    const caps = await vids.panoptoCaptions(l.host, [l.video_id]);
    const text = vids.captionsToText(caps[l.video_id]);
    if (!text) throw new Error(`"${l.title}" has no captions yet, so CampusPilot can't read it.`);
    const doc = { key, course_id: courseId, kind: "page", video: true, title: l.title, module: l.module || "Lecture videos", version: l.video_id,
      text: `Transcript of the recorded lecture "${l.title}"${l.date ? ` (${new Date(l.date).toLocaleDateString()})` : ""}:\n\n${text}`, images: [], visual: false, url: l.url };
    await lib.putDoc(doc);
    return doc;
  }

  if (l.type === "Page") {
    const p = await c.page(courseId, l.page_url);
    if (!p || isLocked(p)) throw new Error(`"${l.title}" is locked`);
    const body = p.body || "";
    const version = p.updated_at || hash(body);
    // Images embedded in the page (diagrams pasted into Canvas pages)
    const ids = [...new Set([...body.matchAll(/\/files\/(\d+)/g)].map((m) => Number(m[1])))]
      .filter((id) => new RegExp(`<img[^>]+/files/${id}\\b`).test(body)).slice(0, 15);
    const images = (await Promise.all(ids.map((id) => c.file(id).catch(() => null))))
      .filter((f) => f && !f.locked_for_user && /^image\//.test(f["content-type"] || "")).map(fileMeta);
    if (existing?.version === version) return { ...existing, images };
    const videoText = await pageVideoText(c, body).catch(() => "");
    const doc = { key, course_id: courseId, kind: "page", title: p.title || l.title, module: l.module || "", version,
      text: stripHtml(body) + videoText, images: images.map(({ id, name, size, type }) => ({ id, name, size, type })), visual: images.length > 0, url: p.html_url };
    await lib.putDoc(doc);
    return { ...doc, images };
  }

  let f = null, err = null;
  try { f = await c.file(l.file_id); } catch (e) { err = e; }
  if (!f || f.locked_for_user) {
    // Canvas won't hand it over right now (the instructor locked it, or Canvas isn't signed in): the copy already read
    // on this computer, or the one in the Google Drive app folder, still works. Practice already made from it stays.
    if (existing && !existing.analysis?.error && (existing.analysis || existing.text)) {
      devlog("lecture", `${key}: Canvas ${err ? "unreachable" : "has it locked"}, using the copy read before`);
      return existing;
    }
    if (existing?.file?.id) {
      try {
        const analysis = await readFileRemote({ ...existing.file, url: null });
        const doc = { ...existing, analysis, visual: !!analysis.visual };
        await lib.putDoc(doc);
        devlog("lecture", `${key}: Canvas ${err ? "unreachable" : "has it locked"}, read the Drive copy`);
        return doc;
      } catch { /* no copy anywhere */ }
    }
    if (err) throw err;
    throw new Error(`Canvas has "${l.title}" locked right now, so CampusPilot can't read it yet.`);
  }
  const file = fileMeta(f);
  const version = `${f.modified_at || f.updated_at || ""}|${f.size}`;
  if (existing?.version === version && !existing.analysis?.error) return { ...existing, file };
  let analysis;
  try { analysis = await readFileRemote(file); } catch (e) { analysis = { error: e.message }; }
  const doc = {
    key, course_id: courseId, kind: "file", title: l.title || file.name, module: l.module || "", version,
    format: formatOf(file.name, file.type), file: { id: file.id, name: file.name, size: file.size, type: file.type },
    analysis, visual: analysis.error ? true : !!analysis.visual, url: l.url || null,
  };
  await lib.putDoc(doc);
  return { ...doc, file };
}

async function syncLibraryCourse(c, courseId, label) {
  const lectures = await c.lectures(courseId);
  let done = 0, failed = 0;
  for (const l of lectures) {
    await progress({ label, done, total: lectures.length });
    try { await ensureLecture(c, courseId, l); } catch { failed++; }
    done++;
  }
  return { lectures: lectures.length, failed, list: lectures };
}


// Gradescope without opening a tab: the hidden page reads it (falls back to a background tab if that doesn't work).
gs.setQuiet(async (what, id) => {
  await ensureOffscreen();
  const r = await chrome.runtime.sendMessage({ target: "offscreen", type: "GS_READ", payload: { what, id } });
  if (!r?.ok) throw new Error(r?.error || "Gradescope read failed");
  return r.r;
});

// ---------- Zips: one archive per course / folder ----------
async function zipCall(type, payload) {
  await ensureOffscreen();
  const r = await chrome.runtime.sendMessage({ target: "offscreen", type, payload });
  if (!r?.ok) throw new Error(r?.error || "zip error");
  return r;
}

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Builds CampusPilot/<name>.zip. items: [{path, url}|{path, text}], plus optional `extra(add)` for streamed sources.
 * Files that can't be fetched are listed in "_Not included.txt" inside the zip and returned in `failed`.
 */
async function buildZip(name, items, { label = "Zipping", extra = null, note = "", saveAs = false } = {}) {
  const id = crypto.randomUUID();
  await zipCall("ZIP_START", { id });
  const failed = [];
  try {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (i % 3 === 0) await progress({ label, done: i, total: items.length });
      try {
        if (it.text != null) await zipCall("ZIP_ADD_TEXT", { id, path: it.path, text: it.text });
        else await zipCall("ZIP_ADD_URL", { id, path: it.path, url: it.url, date: it.date });
        it.ok = true;
      } catch (e) { failed.push({ ...it, error: e.message }); }
    }
    if (extra) failed.push(...(await extra(id)));
    const listed = failed.filter((f) => f.path);
    if (listed.length || note) {
      await zipCall("ZIP_ADD_TEXT", { id, path: "_Not included.txt", text:
        (note ? note + "\n\n" : "") +
        (listed.length ? "These files couldn't be added to this zip:\n\n" + listed.map((f) => `- ${f.path}: ${f.error}`).join("\n") : "") });
    }
    const { url, size, count } = await zipCall("ZIP_FINISH", { id });
    await progress({ label: "Saving zip…" });
    const dlId = await download(url, `CampusPilot/${safeName(name)}.zip`, { conflictAction: "uniquify", saveAs });
    const state = await waitForDownload(dlId, saveAs ? 60 * 60e3 : undefined);
    zipCall("ZIP_REVOKE", { url }).catch(() => {});
    if (state === "interrupted" && saveAs) throw new Error("Backup not saved (the save window was closed).");
    if (state !== "complete") throw new Error("Chrome couldn't save the zip");
    return { name: `${safeName(name)}.zip`, size, count, failed, downloadId: dlId };
  } catch (e) {
    zipCall("ZIP_ABORT", { id }).catch(() => {});
    throw e;
  }
}

// Remembers what went into earlier zips so "only what's new" zips skip unchanged files.
async function zipIndex() { return (await chrome.storage.local.get("zipIndex")).zipIndex || {}; }
async function saveZipIndex(idx) { await chrome.storage.local.set({ zipIndex: idx }); }


// Course files + my submissions → "CampusPilot/<course> - files - <date>.zip" (one per course).
// Anything the zip builder can't fetch is downloaded loose into a clearly named folder instead.
async function zipCourseFiles(files, { onlyNew = true } = {}) {
  const idx = await zipIndex();
  const byCourse = new Map();
  let skipped = 0;
  for (const f of files) {
    if (onlyNew && f.key && idx[f.key] === f.version) { skipped++; continue; }
    if (!byCourse.has(f.course)) byCourse.set(f.course, []);
    byCourse.get(f.course).push(f);
  }
  const zips = [];
  let done = 0, failed = 0;
  for (const [course, list] of byCourse) {
    const items = list.map((f) => ({ ...f, path: `${f.folder || ""}/${f.name}` }));
    const z = await buildZip(`${course} - files - ${today()}${onlyNew && Object.keys(idx).length ? " (new & changed)" : ""}`, items, { label: `Zipping ${course}` });
    for (const it of items) if (it.ok && it.key) idx[it.key] = it.version;
    done += z.count - (z.failed.length ? 1 : 0);
    if (z.failed.length) {
      const loose = z.failed.filter((x) => x.url).map((x) => ({ ...x, course: `${course} - files not in zip` }));
      const r = await downloadAll(loose, `Downloading ${loose.length} files separately`, { onlyNew: false });
      failed += r.failed;
      for (const x of loose) if (x.key) idx[x.key] = x.version;
    }
    zips.push(z.name);
  }
  await saveZipIndex(idx);
  return { done, skipped, failed, zips };
}

// ---------- Actions ----------
// Where Canvas itself places the student in a course: the Canvas sections they're enrolled in, and their groups in it.
// Section names that are just the course's own name say nothing, so they're dropped.
async function canvasPlacement(c, courseId, course, groupsP) {
  const norm = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const same = (n) => [course?.name, course?.code, course?.course_code].some((x) => x && norm(x) === norm(n));
  const info = await c.optional(`/courses/${courseId}`, { "include[]": "sections" }, { all: false }).catch(() => null);
  const sections = [...new Set((info?.sections || []).map((x) => x.name).filter((n) => n && !same(n)))].slice(0, 6);
  const groups = [...new Set(((await groupsP) || []).filter((g) => String(g.course_id) === String(courseId)).map((g) => g.name).filter(Boolean))].slice(0, 8);
  return { sections, groups };
}

const actions = {
  async GET_SETTINGS() { return settings(); },

  // ---------- to-do: mark an item done (or undo) ----------
  async MARK_DONE({ courseId, assignmentId, done = true }) {
    const s = await settings();
    const doneItems = { ...(s.doneItems || {}) };
    const key = `${courseId}:${assignmentId}`;
    if (done) doneItems[key] = Date.now(); else delete doneItems[key];
    // forget marks older than 6 months
    for (const [k, at] of Object.entries(doneItems)) if (Date.now() - at > 180 * 864e5) delete doneItems[k];
    await chrome.storage.local.set({ settings: { ...s, doneItems, settingsUpdatedAt: Date.now() } });
    const { snapshot } = await chrome.storage.local.get("snapshot");
    if (snapshot) { gs.applyMarked(snapshot, doneItems); await chrome.storage.local.set({ snapshot }); await updateBadge(snapshot); }
    return true;
  },

  // ---------- the actual material behind each assignment (for plans and AI help) ----------
  // For each assignment: the files linked in its instructions (homework PDFs, lab files, data sets), read into text.
  // Read-only, skips locked files, caps sizes so a request stays a sensible length.
  async ASSIGNMENT_MATERIALS({ items = [], perFile = 9000, total = 60000 } = {}) {
    const c = await client();
    const out = {};
    let used = 0;
    for (const { courseId, id } of items.slice(0, 12)) {
      const a = await c.optional(`/courses/${courseId}/assignments/${id}`, {}, { all: false }).catch(() => null);
      if (!a || a.locked_for_user || a.is_quiz_assignment || (a.submission_types || []).includes("online_quiz")) continue; // never quizzes or locked work
      const html = a.description || "";
      const ids = [...new Set([...html.matchAll(/\/files\/(\d+)/g)].map((m) => Number(m[1])))].slice(0, 6);
      const files = [];
      for (const fid of ids) {
        const f = (await c.optional(`/courses/${courseId}/files/${fid}`, {}, { all: false }).catch(() => null)) || (await c.file(fid).catch(() => null));
        if (!f || f.locked_for_user) { files.push({ name: f?.display_name || `file ${fid}`, skipped: f?.locked_for_user ? "locked" : "not available" }); continue; }
        const meta = fileMeta(f);
        let text = "", note = "";
        if (used < total) {
          try {
            const r = await readFileRemote(meta);
            text = r.text || "";
            if (/\.ipynb$/i.test(meta.name)) text = notebookText(text);
            if (/\.(csv|tsv)$/i.test(meta.name)) { const lines = text.split("\n"); text = lines.slice(0, 16).join("\n") + (lines.length > 16 ? `\n… (${lines.length - 1} rows in total)` : ""); }
            if (!text.trim() && r.visual) note = "handwritten or image-only; attached as a file instead";
          } catch (e) { note = e.message; }
        }
        text = text.replace(/\n{3,}/g, "\n\n").trim().slice(0, Math.min(perFile, Math.max(0, total - used)));
        used += text.length;
        files.push({ name: meta.name, url: meta.url, type: meta.type, size: meta.size, text, note });
      }
      out[`${courseId}:${id}`] = { files };
    }
    return out;
  },

  // Re-check Gradescope right now (for plans), so turned-in work isn't planned again.
  async CONN_SCAN({ force = false } = {}) { await scanConnections({ force }); return (await settings()).connFound || null; },
  async GS_RECHECK({ force = true, linkFromCanvas = false } = {}) {
    devlog("gradescope", "sync pressed", { linkFromCanvas }); await checkTurnedIn({ force, linkFromCanvas }).catch(() => {}); const { snapshot, gsLastCheck } = await chrome.storage.local.get(["snapshot", "gsLastCheck"]); return Object.assign(snapshot || {}, { gsLastCheck }); },

  // ---------- search across everything ----------
  async SEARCH({ q, courseId = null, limit = 40, fresh = false }) {
    if (fresh) searchCache = null;
    const chunks = await searchChunks();
    const results = searchLib.search(chunks.list, q, { courseId, limit });
    return { results, stats: chunks.stats };
  },

  // ---------- focus timer ----------
  async FOCUS_START(opts) { const f = await focusTimer.start(opts); tickAlarm(true); return f; },
  async FOCUS_PAUSE() { return focusTimer.pause(); },
  async FOCUS_RESUME() { return focusTimer.resume(); },
  async FOCUS_EXTEND({ minutes = 5 } = {}) { const f = await focusTimer.extend(minutes); tickAlarm(true); return f; },
  async FOCUS_STOP() { await focusTimer.stop(restoreBadge); tickAlarm(false); return true; },
  async FOCUS_SKIP() { const r = await focusTimer.skip(restoreBadge); await focusNotify(r?.note); tickAlarm(r?.state?.phase === "break"); return r?.state || r; },

  async SAVE_SETTINGS(patch) {
    const s = { ...(await settings()), ...patch, settingsUpdatedAt: Date.now() };
    await chrome.storage.local.set({ settings: s });
    return s;
  },

  async SYNC() {
    chrome.storage.local.remove("lectureChecked").catch(() => {}); // a refresh also re-checks lecture lists when they're next shown
    const c = await client();
    const snapshot = await c.snapshot({ onlyFavorites: (await settings()).onlyFavorites !== false });
    const { gsSubmitted = {}, snapshot: prev } = await chrome.storage.local.get(["gsSubmitted", "snapshot"]);
    gs.applyTurnedIn(snapshot, gsSubmitted);
    gs.applyMarked(snapshot, (await settings()).doneItems);
    await chrome.storage.local.set({ snapshot });
    const hidden = new Set((await settings()).hiddenCourses || []);
    await recordChanges(diffSnapshots(prev, snapshot).filter((c) => !hidden.has(c.courseId))).catch(() => {});
    await updateBadge(snapshot);
    // New or not-looked-at-this-week courses: see which connections they use (in the background).
    scanConnections().catch(() => {});
    return snapshot;
  },

  // Full announcements for the in-Canvas expanded view (longer history, full text).
  async ANNOUNCEMENTS_FULL({ days = 120 } = {}) {
    const s = await settings();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const ids = (snapshot?.courses || []).map((c) => c.id).filter((id) => !(s.hiddenCourses || []).includes(id));
    if (!ids.length) return [];
    const list = await (await client()).announcements(ids, days);
    return list.map((a) => ({
      id: a.id, course_id: Number(String(a.context_code).replace("course_", "")),
      title: a.title, posted_at: a.posted_at, url: a.html_url, unread: a.read_state === "unread",
      author: a.author?.display_name || a.user_name || "", message: stripHtml(a.message || "").slice(0, 8000),
    })).sort((a, b) => Date.parse(b.posted_at) - Date.parse(a.posted_at));
  },

  async SCAN({ courseIds }) {
    const c = await client();
    const out = {};
    let i = 0;
    for (const id of courseIds) {
      await progress({ label: "Checking what's in your courses", done: i++, total: courseIds.length });
      out[id] = await c.scanCourse(id).catch((e) => ({ error: e.message }));
    }
    await progress(null);
    return out;
  },

  // want: {syllabus, assignments, modules, pages, discussions, announcements, files, myFiles}
  // mode: "new" = only what changed since this course's last export, "all" = everything.
  async EXPORT({ courseIds, want, mode = "new" }) {
    const c = await client();
    const { snapshot, exportIndex = {} } = await chrome.storage.local.get(["snapshot", "exportIndex"]);
    const names = Object.fromEntries((snapshot?.courses || []).map((x) => [x.id, x.code || x.name]));
    const contents = [];
    const toDownload = [];
    let i = 0;
    for (const id of courseIds) {
      i++;
      const label = `Reading ${names[id] || "course"} (${i}/${courseIds.length})`;
      await progress({ label, done: i - 1, total: courseIds.length });
      const last = exportIndex[id];
      const prev = mode === "new" && last ? last.fp : {};
      const content = await c.courseContent(id, want, (part) => progress({ label: `${label}: ${part}`, done: i - 1, total: courseIds.length }), prev);
      content.since = mode === "new" && last ? last.at : null;
      contents.push(content);
      // Merge so categories not chosen this time keep their earlier fingerprints.
      exportIndex[id] = { at: new Date().toISOString(), fp: { ...(last?.fp || {}), ...content.fp } };
      if (want.files) toDownload.push(...(await c.collectFiles(id)).list.map((f) => ({ ...f, course: names[id] || id, folder: ["Course files", f.folder].filter(Boolean).join("/") })));
      if (want.myFiles) toDownload.push(...(await c.myFiles(id)).map((f) => ({ ...f, course: names[id] || id })));
    }
    let downloads = null;
    if (toDownload.length) downloads = await zipCourseFiles(toDownload, { onlyNew: mode === "new" });
    await chrome.storage.local.set({ exportIndex });
    await progress(null);
    contents.forEach((x) => delete x.fp);
    return { contents, downloads, mode };
  },

  async EXPORT_HISTORY() {
    const { exportIndex = {} } = await chrome.storage.local.get("exportIndex");
    return Object.fromEntries(Object.entries(exportIndex).map(([id, v]) => [id, v.at]));
  },

  async RESET_HISTORY() {
    await chrome.storage.local.remove(["exportIndex", "downloadIndex", "jupyterSent", "packIndex", "zipIndex"]);
    return true;
  },

  // ---------- Library ----------
  async LIBRARY_ENSURE({ courseId, lectures }) {
    const c = await client();
    const out = [];
    for (let i = 0; i < lectures.length; i++) {
      await progress({ label: `Reading ${lectures[i].title}`, done: i, total: lectures.length });
      try { out.push(await ensureLecture(c, courseId, lectures[i])); }
      catch (e) { out.push({ key: docKey(courseId, lectures[i]), title: lectures[i].title, error: e.message }); }
    }
    await progress(null);
    searchCache = null;
    return out;
  },

  // A lecture file saved on this computer (downloaded here, with the file servers' permissions, when the slide viewer
  // or Gemini couldn't get it themselves).
  async FILE_SAVE({ file }) {
    await ensureOffscreen();
    const save = (f) => chrome.runtime.sendMessage({ target: "offscreen", type: "SAVE_FILE", payload: { url: f.url, name: f.name, mime: f.type, id: f.id } });
    // the copy in Google Drive first (no Canvas file storage needed), then Canvas
    if (!(await filecache.hasFile(file).catch(() => false)) && await gsync.restoreFile(file).catch(() => null)) return { saved: true, fromDrive: true };
    let r = await save(file);
    // The saved download link may have expired: ask Canvas for a fresh one and try again.
    if (!r?.ok && file.id) {
      const fresh = await (await client()).file(file.id).catch(() => null);
      if (fresh?.url) r = await save({ ...file, url: fresh.url });
    }
    // Canvas won't hand it over: the copy backed up in Google Drive (when sync is on).
    if (!r?.ok && await gsync.restoreFile(file).catch(() => null)) return { saved: true, fromDrive: true };
    if (!r?.ok) throw new Error(r?.error || "couldn't save the file");
    if (r.data?.saved && !r.data.had) driveBackupSoon();
    return r.data;
  },
  // Keeps a copy of every lecture file CampusPilot has read (not videos), a few at a time, so nothing depends on
  // Canvas handing the file over again later.
  async FILES_BACKUP({ max = 25 } = {}) {
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const fc = filecache;
    let saved = 0, tried = 0;
    for (const c of snapshot?.courses || []) {
      for (const d of await lib.docsForCourse(c.id).catch(() => [])) {
        const f = d.file;
        if (d.kind !== "file" || !f?.url || d.video || !fc.keepable(f.name, f.type) || (f.size || 0) > fc.MAX_FILE) continue;
        if (await fc.hasFile(f)) continue;
        if (tried++ >= max) { driveBackupSoon(5e3); return { saved, more: true }; }
        try { if ((await actions.FILE_SAVE({ file: f }))?.saved) saved++; } catch { /* next time */ }
      }
    }
    driveBackupSoon(5e3);
    return { saved, more: false };
  },
  async LIBRARY_SYNC({ courseIds } = {}) {
    searchCache = null;
    const s = await settings();
    const ids = courseIds || s.libraryCourses;
    const c = await client();
    const { snapshot, libraryMeta = {} } = await chrome.storage.local.get(["snapshot", "libraryMeta"]);
    const names = Object.fromEntries((snapshot?.courses || []).map((x) => [x.id, x.code || x.name]));
    const results = {};
    try {
      for (const id of ids) {
        const r = await syncLibraryCourse(c, id, `Saving lectures: ${names[id] || "course"}`);
        if (s.libraryMirror.includes(id)) {
          const files = [];
          for (const l of r.list.filter((x) => x.type === "File")) {
            const f = await c.file(l.file_id).catch(() => null);
            if (f && !f.locked_for_user) files.push({ ...fileMeta(f), course: names[id] || id, folder: `Lectures/${l.module}`, key: `f:${f.id}`, version: `${f.modified_at || f.updated_at || ""}|${f.size}` });
          }
          r.mirrored = await downloadAll(files, `Updating copies in Downloads: ${names[id] || "course"}`);
        }
        delete r.list;
        results[id] = r;
        libraryMeta[id] = { at: Date.now(), ...r };
      }
    } finally {
      await chrome.storage.local.set({ libraryMeta });
      await progress(null);
    }
    return results;
  },

  // Everything needed to write a Project pack: course overview + every lecture (read into the library first).
  async PROJECT_DATA({ courseIds }) {
    const c = await client();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const names = Object.fromEntries((snapshot?.courses || []).map((x) => [x.id, x.code || x.name]));
    const out = [];
    try {
      for (const id of courseIds) {
        const label = `Preparing ${names[id] || "course"}`;
        await progress({ label: `${label}: overview` });
        const overview = await c.courseContent(id, { syllabus: true, assignments: true, modules: true, discussions: true, announcements: true }, () => {}, {});
        delete overview.fp;
        const lectures = await c.lectures(id);
        const docs = [];
        for (let i = 0; i < lectures.length; i++) {
          await progress({ label: `${label}: reading lectures`, done: i, total: lectures.length });
          try { docs.push({ lecture: lectures[i], doc: await ensureLecture(c, id, lectures[i]) }); }
          catch (e) { docs.push({ lecture: lectures[i], error: e.message }); }
        }
        out.push({ id, name: names[id] || overview.name, overview, docs });
      }
    } finally { await progress(null); }
    return out;
  },

  // courses: [{ name, howto, files: [{path, text} | {path, url, key, version}] }] → one zip per course
  async PROJECT_ZIP({ courses, onlyNew = true }) {
    const idx = await zipIndex();
    const results = [];
    try {
      for (const c of courses) {
        const changed = c.files.filter((f) => {
          const k = f.key || `pm:${c.name}:${f.path}`;
          const v = f.version || hash(f.text || "");
          return !(onlyNew && idx[k] === v);
        });
        if (!changed.length) { results.push({ course: c.name, unchanged: true }); continue; }
        const items = [{ path: "How to use these files.md", text: c.howto }, ...changed];
        const z = await buildZip(`Project - ${c.name} - ${today()}${onlyNew && changed.length < c.files.length ? " (new & changed)" : ""}`, items, { label: `Zipping ${c.name}` });
        for (const f of changed) if (f.ok) idx[f.key || `pm:${c.name}:${f.path}`] = f.version || hash(f.text || "");
        results.push({ course: c.name, zip: z.name, files: z.count, failed: z.failed.length, unchangedFiles: c.files.length - changed.length, downloadId: z.downloadId });
      }
    } finally { await saveZipIndex(idx); await progress(null); }
    return results;
  },

  // Any list of Canvas files → one zip per course (used by the action sheet's Download).
  async ZIP_FILES({ files, onlyNew = true }) {
    try { return await zipCourseFiles(files, { onlyNew }); } finally { await progress(null); }
  },

  // A course's files and/or my own submissions → that course's zip.
  async COURSE_FILES_ZIP({ courseId, courseFiles = true, mine = false, onlyNew = true, estimate = false }) {
    const c = await client();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const course = snapshot?.courses.find((x) => x.id === courseId);
    const name = course?.code || course?.name || String(courseId);
    const list = [];
    try {
      await progress({ label: `Listing ${name} files` });
      if (courseFiles) list.push(...(await c.collectFiles(courseId)).list.map((f) => ({ ...f, course: name, folder: ["Course files", f.folder].filter(Boolean).join("/") })));
      if (mine) list.push(...(await c.myFiles(courseId)).map((f) => ({ ...f, course: name })));
      if (!list.length) return { zips: [], done: 0, skipped: 0, failed: 0, empty: true, bytes: 0, count: 0 };
      if (estimate) {
        const idx = await zipIndex();
        const todo = onlyNew ? list.filter((f) => !(f.key && idx[f.key] === f.version)) : list;
        return { bytes: todo.reduce((n, f) => n + (f.size || 0), 0), count: todo.length };
      }
      return await zipCourseFiles(list, { onlyNew });
    } finally { await progress(null); }
  },

  // Grades + where the weights come from: Canvas groups, else the Syllabus tab, else syllabus pages/files (PDF, Word).
  // Everything from the chosen courses in one zip, laid out like Canvas (modules, sections, files, pages,
  // assignments, announcements, syllabus) plus my submissions and grades. Chrome asks where to save it.
  async FULL_BACKUP({ courseIds, estimate = false, transcripts = true, videoFiles = false }) {
    const c = await client();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const key = JSON.stringify([...courseIds].sort());
    let plans = backupPlanCache?.key === key && Date.now() - backupPlanCache.at < 15 * 60e3 ? backupPlanCache.plans : null;
    try {
      if (!plans) {
        plans = [];
        for (const [i, id] of courseIds.entries()) {
          const course = snapshot?.courses.find((x) => x.id === id);
          const label = course?.code || course?.name || String(id);
          const root = safeName(`${course?.code && course.code !== course.name ? course.code + " - " : ""}${course?.name || id}`).slice(0, 80);
          const plan = await c.backupPlan(id, root, (msg) => progress({ label: `${label}: ${msg}`, done: i, total: courseIds.length }));
          let videos = [];
          try { const v = await actions.VIDEOS({ courseId: id }); if (v.state === "ok") videos = v.videos; } catch { /* no video site */ }
          plans.push({ ...plan, root, label, courseId: id, videos });
        }
        backupPlanCache = { key, at: Date.now(), plans };
      }
      const fileBytes = plans.reduce((n, p) => n + p.items.reduce((m, it) => m + (it.size || 0), 0), 0);
      const videoMinutes = plans.reduce((n, p) => n + p.videos.reduce((m, v) => m + (v.minutes || 0), 0), 0);
      const videoCount = plans.reduce((n, p) => n + p.videos.length, 0);
      const hubSets = await hubFilesFor(plans.map((p) => p.courseId));
      const gsSets = await gsLinkedCourses(plans.map((p) => p.courseId));
      const hubBytes = hubSets.reduce((n, h) => n + h.files.reduce((m, f) => m + (f.size || 0), 0), 0);
      if (estimate) return { bytes: fileBytes + hubBytes, items: plans.reduce((n, p) => n + p.items.length, 0) + hubSets.reduce((n, h) => n + h.files.length, 0), videoCount, videoMinutes, videoBytes: videoMinutes * VIDEO_BYTES_PER_MIN,
        gradescope: gsSets.length, jupyter: hubSets.length };
      const bytes = plans.reduce((n, p) => n + p.items.reduce((m, it) => m + (it.size || 0), 0), 0);
      const note = (list) => list.filter((p) => p.skipped.length).map((p) => `${p.root}\n${p.skipped.map((x) => `- ${x}`).join("\n")}`).join("\n\n");
      const head = "Quizzes, tests and outside tools are never opened by CampusPilot, and locked items are skipped. These weren't included:";
      // One zip with every course: course-backup-<date>_<time>.zip (safe as a file name everywhere).
      const groups = [plans];
      const out = [];
      const d = new Date(), pad = (x) => String(x).padStart(2, "0");
      const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
      for (const g of groups) {
        const name = `course-backup-${stamp}`;
        const items = g.flatMap((p) => p.items);
        const n = note(g);
        const gsCourses = gsSets;
        const s2 = await settings();
        const withTranscripts = transcripts && s2.videoHost && g.some((p) => p.videos.length);
        const extra = gsCourses.length || withTranscripts || hubSets.length ? async (id) => {
          const failed = [];
          // JupyterHub: the course's notebooks and data, as they are on the hub: <course>/JupyterHub/<path>
          for (const set of hubSets) {
            const plan = g.find((p) => p.courseId === set.courseId);
            const at = `${plan.root}/JupyterHub`;
            try {
              const hub = await checkHub(set.hub);
              const serverBase = await serverFor(hub);
              const r = await hubApi.streamFiles(hub, serverBase, set.files.map((f) => f.path), {
                addChunk: (pth, b64) => zipCall("ZIP_CHUNK", { id, path: `${at}/${pth}`, b64 }),
                commit: (pth) => zipCall("ZIP_COMMIT", { id, path: `${at}/${pth}`, date: set.files.find((f) => f.path === pth)?.last_modified }),
                onProgress: (i, n2) => progress({ label: `${plan.label}: JupyterHub files`, done: i, total: n2 }),
              });
              failed.push(...r.failed.map((x) => ({ path: `${at}/${x.path}`, error: x.error })));
            } catch (e) { failed.push({ path: at, error: `JupyterHub: ${e.message}` }); }
          }
          // Lecture video transcripts as text files: <course>/Lecture videos/<date> <title>.txt
          if (withTranscripts) for (const p of g) {
            const list = p.videos;
            for (let k = 0; k < list.length; k += 10) {
              const batch = list.slice(k, k + 10);
              await progress({ label: `${p.label}: video transcripts`, done: k, total: list.length });
              const caps = await vids.panoptoCaptions(s2.videoHost, batch.map((v) => v.video_id)).catch(() => ({}));
              for (const v of batch) {
                const text = vids.captionsToText(caps[v.video_id]);
                const name = `${p.root}/Lecture videos/${v.date ? v.date.slice(0, 10) + " " : ""}${safeName(v.title).slice(0, 80)}.txt`;
                if (text) await zipCall("ZIP_ADD_TEXT", { id, path: name, text: `${v.title}\n${v.date ? new Date(v.date).toLocaleString() : ""}\n${v.url}\n\n${text}\n` });
                else failed.push({ path: name, error: "no captions" });
              }
            }
          }
          for (const { courseId: cid, gsId } of gsCourses) {
            const plan = g.find((p) => p.courseId === cid);
            try {
              const r = await gs.streamCourse(gsId, {
                prefix: `${plan.root}/My submissions/Gradescope`,
                addChunk: (path, b64) => zipCall("ZIP_CHUNK", { id, path, b64 }),
                commit: (path) => zipCall("ZIP_COMMIT", { id, path }),
                addUrl: (path, url) => zipCall("ZIP_ADD_URL", { id, path, url }),
                onProgress: (i, n2, nm) => progress({ label: `Gradescope: ${nm}`, done: i, total: n2 }),
              });
              failed.push(...r.failed);
            } catch (e) { failed.push({ path: `${plan.root}/My submissions/Gradescope`, error: e.message }); }
          }
          return failed;
        } : null;
        const z = await buildZip(name, items, { label: `Zipping ${items.length} items`, note: n ? `${head}\n\n${n}` : "", saveAs: true, extra });
        out.push({ name: z.name, count: z.count, failed: z.failed.length, size: z.size, downloadId: z.downloadId });
      }
      // Video files are already compressed and very large, so they're saved as they are (not zipped),
      // in Downloads › CampusPilot › <course> › Lecture videos, and only when the video site allows downloads.
      let videos = null;
      if (videoFiles) videos = await downloadVideoFiles(plans.flatMap((p) => p.videos.map((v) => ({ ...v, course: p.label }))));
      backupPlanCache = null;
      return { zips: out, items: plans.reduce((n, p) => n + p.items.length, 0), bytes: fileBytes, videos };
    } finally { await progress(null); }
  },

  // ---------- Google sign-in & sync ----------
  async SYNC_STATUS() {
    const { syncAccount = null, syncState = null } = await chrome.storage.local.get(["syncAccount", "syncState"]);
    return { ready: gsync.oauthReady(), account: syncAccount, state: syncState };
  },
  async SYNC_SIGN_IN() { const account = await gsync.signIn(); const r = await gsync.syncNow(); driveBackupSoon(10e3); return { account, state: r }; },
  // Another extension themes Canvas (content/probe.js + look.js): remembered for the notice on Home.
  async OTHER_THEME({ names = [], ours = false, kept = false }) {
    const { otherTheme } = await chrome.storage.local.get("otherTheme");
    const key = [...names].sort().join(", ");
    if (otherTheme?.key === key && otherTheme.ours === ours && otherTheme.kept === kept && Date.now() - otherTheme.at < 864e5) return true;
    await chrome.storage.local.set({ otherTheme: { key, names: [...names].sort(), ours, kept, at: Date.now() } });
    return true;
  },
  // ---------- Report a problem ----------
  // An error from CampusPilot's own scripts on a Canvas page (content/probe.js).
  async LOG_ERROR({ where = "canvas", msg = "", stack = "" }) { await logError(String(where).slice(0, 60), { message: msg, stack }); return true; },
  // The Canvas tab the student was most likely on: the active one, else the most recently used.
  async CANVAS_STATE() {
    const tab = await canvasTab();
    if (!tab) return { found: false };
    const shape = await chrome.tabs.sendMessage(tab.id, { type: "CP_PROBE" }, { frameId: 0 }).catch(() => null);
    return { found: true, tabId: tab.id, active: !!tab.active, ...(shape || { probe: "no answer (CampusPilot doesn't run on this page, or the tab needs a reload)" }) };
  },
  // "Try this page without CampusPilot": one reload with CampusPilot's Canvas changes off, then back on.
  async CANVAS_OFF_TEST({ tabId }) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error("That Canvas tab is closed. Open the page again and try once more.");
    await chrome.storage.local.set({ cpPause: { until: Date.now() + 120e3, host: new URL(tab.url).host } });
    await chrome.tabs.reload(tabId);
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    return true;
  },
  async CANVAS_OFF_END({ tabId, reload = true }) {
    await chrome.storage.local.remove("cpPause");
    if (reload && tabId) await chrome.tabs.reload(tabId).catch(() => {});
    return true;
  },
  async DRIVE_FILES_INFO() { const m = await gsync.driveFiles(); return { count: m.size, bytes: [...m.values()].reduce((a, f) => a + f.size, 0) }; },
  async DRIVE_FILES_CLEAR() { await gsync.clearDriveFiles(); return true; },
  async SYNC_SIGN_OUT() { await gsync.signOut(); return true; },
  async SYNC_NOW() { return gsync.syncNow(); },

  // ---------- Lecture videos (Panopto) ----------
  // Finds the school's Panopto address from links in courses (modules, syllabus) so the student doesn't have to.
  async VIDEO_DETECT() {
    const c = await client();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    for (const course of (snapshot?.courses || []).slice(0, 8)) {
      const mods = await c.optional(`/courses/${course.id}/modules`, { "include[]": "items", per_page: 50 }).catch(() => null);
      const urls = (mods || []).flatMap((m) => (m.items || []).map((i) => `${i.external_url || ""} ${i.title || ""}`)).join(" ");
      const found = vids.panoptoLinksIn(urls)[0]?.host || (urls.match(/https?:\/\/([a-z0-9.-]*panopto\.(?:com|eu|ca|com\.au))/i) || [])[1];
      if (found) return { host: found.toLowerCase() };
      const info = await c.course(course.id).catch(() => null);
      const h2 = vids.panoptoLinksIn(info?.syllabus_body || "")[0]?.host;
      if (h2) return { host: h2 };
    }
    return { host: null };
  },
  // One course's recordings: transcripts as one zip of text files, or the video files themselves.
  async VIDEO_TRANSCRIPTS_ZIP({ courseId, videoIds = null }) {
    const s = await settings();
    const v = await actions.VIDEOS({ courseId });
    if (v.state !== "ok") throw new Error("Connect your lecture video site first.");
    const list = videoIds ? v.videos.filter((x) => videoIds.includes(x.video_id)) : v.videos;
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const course = snapshot?.courses.find((x) => x.id === courseId);
    let added = 0;
    try {
      const z = await buildZip(`Lecture transcripts - ${course?.code || v.folderName} - ${today()}`, [], {
        label: "Zipping transcripts",
        extra: async (id) => {
          const failed = [];
          for (let k = 0; k < list.length; k += 10) {
            const batch = list.slice(k, k + 10);
            await progress({ label: "Reading captions", done: k, total: list.length });
            const caps = await vids.panoptoCaptions(s.videoHost, batch.map((x) => x.video_id)).catch(() => ({}));
            for (const x of batch) {
              const text = vids.captionsToText(caps[x.video_id]);
              const path = `${x.date ? x.date.slice(0, 10) + " " : ""}${safeName(x.title).slice(0, 80)}.txt`;
              if (text) { await zipCall("ZIP_ADD_TEXT", { id, path, text: `${x.title}\n${x.date ? new Date(x.date).toLocaleString() : ""}\n${x.url}\n\n${text}\n` }); added++; }
              else failed.push({ path, error: "no captions" });
            }
          }
          return failed;
        },
      });
      return { zip: z.name, added, noCaptions: list.length - added, downloadId: z.downloadId };
    } finally { await progress(null); }
  },
  async VIDEO_FILES({ courseId, videoIds = null, estimate = false }) {
    const v = await actions.VIDEOS({ courseId });
    if (v.state !== "ok") throw new Error("Connect your lecture video site first.");
    const list = videoIds ? v.videos.filter((x) => videoIds.includes(x.video_id)) : v.videos;
    if (estimate) return { count: list.length, minutes: list.reduce((n, x) => n + (x.minutes || 0), 0), bytes: list.reduce((n, x) => n + (x.minutes || 0), 0) * VIDEO_BYTES_PER_MIN };
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const course = snapshot?.courses.find((x) => x.id === courseId);
    return downloadVideoFiles(list.map((x) => ({ ...x, course: course?.code || v.folderName })));
  },
  async VIDEO_LOGIN() { const s = await settings(); if (s.videoHost) await vids.openPanoptoLogin(s.videoHost); return true; },
  // The recordings for one course: Panopto folder matched by name (the student can pick another).
  async VIDEOS({ courseId, refresh = false }) {
    const s = await settings();
    if (!s.videoHost) return { state: "setup" };
    if (!(await chrome.permissions.contains({ origins: vids.panoptoOrigins(s.videoHost) }).catch(() => false))) return { state: "permission", host: s.videoHost };
    let cache = refresh ? null : (await chrome.storage.session.get("videoSessions")).videoSessions;
    if (!cache || cache.host !== s.videoHost || Date.now() - cache.at > 15 * 60e3) {
      const r = await vids.panoptoSessions(s.videoHost);
      if (r.state !== "ok") return { state: r.state, host: s.videoHost };
      cache = { host: s.videoHost, at: Date.now(), sessions: r.sessions };
      await chrome.storage.session.set({ videoSessions: cache });
    }
    const folders = new Map();
    for (const v of cache.sessions) {
      if (!folders.has(v.folderId)) folders.set(v.folderId, { id: v.folderId, name: v.folder, count: 0, latest: "" });
      const f = folders.get(v.folderId); f.count++; if ((v.date || "") > f.latest) f.latest = v.date || "";
    }
    const list = [...folders.values()].sort((a, b) => b.latest.localeCompare(a.latest));
    const pick = s.videoFolderMap?.[courseId];
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const course = snapshot?.courses.find((x) => x.id === courseId);
    const folder = pick === "none" ? null : pick ? list.find((f) => f.id === pick) : course ? vids.matchFolder(course, list) : null;
    const videos = folder ? cache.sessions.filter((v) => v.folderId === folder.id).sort((a, b) => (b.date || "").localeCompare(a.date || "")) : [];
    return { state: "ok", host: s.videoHost, folders: list, folderId: folder?.id || null, folderName: folder?.name || null,
      videos: videos.map((v) => ({ key: `${courseId}:V:${v.id}`, doc_key: `${courseId}:V:${v.id}`, type: "Video", video_id: v.id, host: s.videoHost, title: v.title, date: v.date, minutes: v.minutes,
        module: "Lecture videos", module_index: 9999, is_lecture: true, url: v.url.startsWith("http") ? v.url : `https://${s.videoHost}${v.url}` })) };
  },

  // ---------- Exam dates ----------
  // From Canvas (exam-named assignments, calendar events), announcements (newest first: they announce changes),
  // and the syllabus, syllabus files and schedule pages. Cached per course; refreshed every few days.
  async EXAMS({ courseId, refresh = false }) {
    const { exams = {} } = await chrome.storage.local.get("exams");
    if (!refresh && exams[courseId] && Date.now() - exams[courseId].at < 24 * 3600e3) return exams[courseId];
    const c = await client();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const course = snapshot?.courses.find((x) => x.id === courseId);
    const ref = course?.start_at ? Date.parse(course.start_at) + 45 * 864e5 : Date.now();
    const texts = [];
    try {
      await progress({ label: `Looking for exam dates in ${course?.code || "the course"}` });
      const info = await c.course(courseId);
      const { sources } = await syllabusSources(c, courseId, info.syllabus_body || "");
      // the syllabus file first (the Syllabus page is often just a pointer to it), then the page
      for (const src of sources.slice(0, 4)) {
        if (src.kind === "page") texts.push({ name: src.name, text: src.text });
        else { try { texts.push({ name: src.name, text: (await readFileRemote(src.file)).text }); } catch { /* unreadable file: skip */ } }
      }
      if (info.syllabus_body) texts.push({ name: "Syllabus page", text: stripHtml(info.syllabus_body) });
      const sched = await c.optional(`/courses/${courseId}/pages`, { search_term: "schedule", per_page: 5 }).catch(() => null);
      for (const p of (sched || []).slice(0, 3)) {
        const pg = await c.optional(`/courses/${courseId}/pages/${encodeURIComponent(p.url)}`, {}, { all: false }).catch(() => null);
        if (pg?.body && !pg.locked_for_user) texts.push({ name: pg.title, text: stripHtml(pg.body) });
      }
      const events = await c.optional("/calendar_events", { type: "event", all_events: true, "context_codes[]": `course_${courseId}`, per_page: 100 }).catch(() => null);
      const announcements = await c.announcements([courseId], 200).catch(() => []);
      const list = collectExams({
        assignments: (course?.assignments || []).map((a) => ({ name: a.name, due_at: a.due_at })),
        events: (events || []).map((e) => ({ title: e.title, start_at: e.start_at, all_day: e.all_day })),
        announcements: (announcements || []).map((a) => ({ title: a.title, message: stripHtml(a.message || ""), posted_at: a.posted_at })),
        texts,
      }, { ref });
      if (exams[courseId]?.list) await recordChanges(diffExams(exams[courseId].list, list, { courseId, course: course?.code || course?.name }));
      exams[courseId] = { list, at: Date.now(), checked: texts.map((t) => t.name) };
      // Keep the syllabus text for Search (it's the student's own course material, stored only in this browser)
      if (texts.length) {
        const { syllabusText = {} } = await chrome.storage.local.get("syllabusText");
        syllabusText[courseId] = { at: Date.now(), url: `${(await settings()).canvasUrl.replace(/\/$/, "")}/courses/${courseId}/assignments/syllabus`,
          text: texts.map((t) => `## ${t.name}\n\n${t.text}`).join("\n\n").slice(0, 400000) };
        await chrome.storage.local.set({ syllabusText });
      }
      await chrome.storage.local.set({ exams });
      return exams[courseId];
    } finally { await progress(null); }
  },
  // Study plan: homework notebooks on the course's hub that match these assignments by name ("hw03.ipynb" ↔
  // "Homework 3"): their problem text (never the student's code or outputs) and a description of the data they use.
  async JUPYTER_HOMEWORK({ courseId, assignments }) {
    const { hub, files, notebooks = [] } = await hubHomework(courseId);
    if (!hub || !notebooks.length) return {};
    const key = (s) => gs.workKey(s).replace(/\b0+(\d)/g, "$1");
    const out = {}, want = [];
    for (const a of assignments) {
      const k = key(a.name);
      // "Lab 02 (Gradescope)" and lab2-pandas.ipynb are the same thing: the kind and number decide.
      const lead = (s) => (s.match(/^([a-z]+) (\d+)\b/) || [])[0] || s;
      const nb = notebooks.find((f) => lead(key(prettyNotebook(f.path).replace(/^hw/i, "homework "))) === lead(k));
      if (nb) { out[a.id] = { path: nb.path }; want.push(nb.path); }
    }
    if (!want.length) return {};
    const server = await serverFor(await checkHub(hub)).catch(() => null);
    if (!server) return {};
    const read = await hubApi.readFiles(hub, server, [...new Set(want)]).catch(() => []);
    for (const [id, v] of Object.entries(out)) {
      const r = read.find((x) => x.path === v.path);
      if (!r?.notebook) { delete out[id]; continue; }
      const data = notebookData(r.content, v.path, files);
      const heads = await hubApi.readHeads(hub, server, data.filter((f) => /\.(csv|tsv|txt|json|geojson)$/i.test(f.path)).map((f) => f.path)).catch(() => ({}));
      out[id] = { name: v.path.split("/").pop(), text: nbProblemText(r.content) + (data.length ? `\n\nData it uses:\n${data.map((f) => summarizeData(f, heads[f.path] || "")).join("\n\n")}` : "") };
    }
    return out;
  },
  // Class meetings some schools put on the Canvas calendar: the last three weeks and the next three (My week turns
  // the ones that repeat weekly into suggestions).
  async CALENDAR_CLASS_TIMES({ courseIds }) {
    const c = await client();
    const start = new Date(Date.now() - 21 * 864e5).toISOString(), end = new Date(Date.now() + 21 * 864e5).toISOString();
    const out = [];
    for (let i = 0; i < courseIds.length; i += 10) {
      const ids = courseIds.slice(i, i + 10);
      const list = await c.optional("/calendar_events", { type: "event", start_date: start, end_date: end, "context_codes[]": ids.map((id) => `course_${id}`), per_page: 100 }).catch(() => null);
      for (const e of list || []) out.push({ title: e.title, start_at: e.start_at, end_at: e.end_at, location_name: e.location_name, location_address: e.location_address, context_code: e.context_code });
    }
    return out;
  },
  // Where Canvas places the student in each course (sections, groups): groups named like a section
  // ("48210 [Jordan Lee] R 10:00AM ILP 4207") go straight onto My week.
  async PLACEMENTS({ courseIds }) {
    const c = await client();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const groupsP = c.optional("/users/self/groups", { context_type: "Course", per_page: 100 }).catch(() => []);
    const out = {};
    for (const id of courseIds) out[id] = await canvasPlacement(c, id, snapshot?.courses.find((x) => x.id === id), groupsP).catch(() => ({ sections: [], groups: [] }));
    return out;
  },
  // My week: the parts of each course's syllabus and course pages that mention days, times and places
  // (lectures, sections, labs, office hours). The student's AI turns them into class times.
  async CLASS_TIME_SOURCES({ courseIds }) {
    const c = await client();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const out = [];
    // Groups the student is in (some courses put each discussion section in its own group).
    const groupsP = c.optional("/users/self/groups", { context_type: "Course", per_page: 100 }).catch(() => []);
    for (const courseId of courseIds) {
      const course = snapshot?.courses.find((x) => x.id === courseId);
      await progress({ label: `Looking for class times in ${course?.code || "your courses"}` });
      try {
        let { syllabusText = {} } = await chrome.storage.local.get("syllabusText");
        if (!syllabusText[courseId] || Date.now() - syllabusText[courseId].at > 7 * 864e5) {
          await actions.EXAMS({ courseId, refresh: true }).catch(() => {});
          ({ syllabusText = {} } = await chrome.storage.local.get("syllabusText"));
        }
        const texts = [syllabusText[courseId]?.text || ""];
        // The course home page, and pages about sections, office hours or course info.
        const front = await c.optional(`/courses/${courseId}/front_page`, {}, { all: false }).catch(() => null);
        if (front?.body && !front.locked_for_user) texts.push(`## Course home page\n${stripHtml(front.body)}`);
        for (const term of ["office", "section", "course info", "contact", "logistics"]) {
          const list = await c.optional(`/courses/${courseId}/pages`, { search_term: term, per_page: 5 }).catch(() => null);
          for (const p of (list || []).slice(0, 2)) {
            const pg = await c.optional(`/courses/${courseId}/pages/${encodeURIComponent(p.url)}`, {}, { all: false }).catch(() => null);
            if (pg?.body && !pg.locked_for_user) texts.push(`## ${pg.title}\n${stripHtml(pg.body)}`);
          }
        }
        const text = [...new Set(texts.map((t) => timeSnippets(t, { max: 3500 })).filter(Boolean))].join("\n…\n").slice(0, 7000);
        out.push({ id: courseId, name: course?.name || String(courseId), code: course?.code || "", text, canvas: await canvasPlacement(c, courseId, course, groupsP) });
      } catch (e) { out.push({ id: courseId, name: course?.name || String(courseId), code: course?.code || "", text: "", error: e.message }); }
    }
    await progress(null);
    return out;
  },
  // Class times, one course at a time (several at once): the syllabus FILE itself goes along (a PDF keeps its tables),
  // with any page about the course staff, office hours or sections, and the student's Canvas sections, so the right
  // section is picked. One careful request per course. Results go straight onto the Study schedule.
  async CLASS_TIMES_FIND({ courseIds }) {
    const c = await client();
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const groupsP = c.optional("/users/self/groups", { context_type: "Course", per_page: 100 }).catch(() => []);
    const one = async (courseId) => {
      const course = snapshot?.courses.find((x) => x.id === courseId);
      const meta = { id: courseId, name: course?.name || String(courseId), code: course?.code || "" };
      try {
        const info = await c.course(courseId).catch(() => ({}));
        const { sources } = await syllabusSources(c, courseId, info.syllabus_body || "");
        const files = [], texts = [];
        const file = sources.find((x) => x.kind === "file");
        if (file) {
          const f = file.file;
          if (/pdf/i.test(f.type || "") || /\.pdf$/i.test(f.name || "")) files.push({ url: f.url, name: f.name, size: f.size, id: f.id, type: f.type });
          else { try { texts.push(`## ${f.name}\n${(await readFileRemote(f)).text.slice(0, 30000)}`); } catch { /* unreadable */ } }
        }
        for (const src of sources.filter((x) => x.kind === "page").slice(0, 2)) texts.push(`## ${src.name}\n${String(src.text).slice(0, 15000)}`);
        if (info.syllabus_body) texts.push(`## Syllabus page\n${stripHtml(info.syllabus_body).slice(0, 15000)}`);
        const front = await c.optional(`/courses/${courseId}/front_page`, {}, { all: false }).catch(() => null);
        if (front?.body && !front.locked_for_user) texts.push(`## Course home page\n${stripHtml(front.body).slice(0, 10000)}`);
        const seen = new Set();
        for (const term of ["office hours", "staff", "instructor", "teaching", "section", "contact", "course info", "logistics"]) {
          const list = await c.optional(`/courses/${courseId}/pages`, { search_term: term, per_page: 5 }).catch(() => null);
          for (const p of (list || []).slice(0, 2)) {
            if (seen.has(p.url)) continue; seen.add(p.url);
            const pg = await c.optional(`/courses/${courseId}/pages/${encodeURIComponent(p.url)}`, {}, { all: false }).catch(() => null);
            if (pg?.body && !pg.locked_for_user) texts.push(`## ${pg.title}\n${stripHtml(pg.body).slice(0, 10000)}`);
          }
        }
        const canvas = await canvasPlacement(c, courseId, course, groupsP).catch(() => null);
        meta.canvas = canvas;
        if (!files.length && !texts.join("").trim()) return { meta, found: null, noText: true };
        const prompt = classTimesPrompt([{ id: courseId, name: meta.name, text: (files.length ? `(The syllabus "${files[0].name}" is attached: read all of it, including its tables.)\n\n` : "") + texts.join("\n\n"), canvas }]);
        const rec = await aiKey();
        const parts = files.length ? await aiFiles(files, rec.key, { save: (f) => actions.FILE_SAVE({ file: f }) }) : [];
        const reply = (await aiGenerate([{ role: "user", parts: [...parts, { text: prompt }] }], { kind: "careful", noLite: true, strict: true, json: true, system: "Reply with JSON only: no code fences and nothing before or after it. Use exactly the shape the request shows inside its code block." })).text;
        return { meta, found: parseSchedule(reply, [meta]) };
      } catch (e) { return { meta, error: e.message }; }
    };
    const results = [];
    const ids = [...courseIds];
    const lanes = Array.from({ length: Math.min(3, ids.length) }, async () => { while (ids.length) results.push(await one(ids.shift())); });
    await progress({ label: "Finding your class times" });
    try { await Promise.all(lanes); } finally { await progress(null); }
    const { week: w0 } = await chrome.storage.local.get("week");
    let week = { ...emptyWeek(), ...(w0 || {}) };
    const found = {};
    for (const r of results) if (r.found?.[r.meta.id]) found[r.meta.id] = { ...r.found[r.meta.id], ...(r.meta.canvas ? { canvas: r.meta.canvas } : {}) };
    week = mergeClasses(week, found);
    for (const r of results) if (r.meta.canvas) week = applyCanvasGroups(week, r.meta.id, r.meta.canvas);
    const missing = results.filter((r) => !found[r.meta.id]?.meetings?.length && !week.classes?.[r.meta.id]?.meetings?.length);
    week.lastFind = { at: Date.now(), missing: missing.map((r) => ({ id: r.meta.id, noText: !!r.noText, skipped: !r.found, error: r.error || null })) };
    await chrome.storage.local.set({ week: { ...week, at: Date.now() } });
    return { got: results.length - missing.length, missing: missing.map((r) => r.meta.code || r.meta.name), steps: sectionSteps(week, courseIds).length };
  },

  // Canvas calendar page: CampusPilot's study time, planned work and class times for the dates shown (drawn on the
  // page only; nothing is written to Canvas).
  async CAL_OVERLAY({ from, to }) {
    const s = await settings();
    const { plan } = await chrome.storage.local.get("plan");
    return { on: s.calendarOverlay !== false, clean: s.calendarClean !== false, hasPlan: !!plan?.tasks?.length, events: await weekItems(from, to) };
  },
  async OPEN_WEEK() { await chrome.tabs.create({ url: chrome.runtime.getURL("week/week.html") }); return true; },
  // Keep My week in Google Calendar: class times and planned study sittings (or study time, without a plan),
  // for the next two weeks. CampusPilot's own events only; replaced whenever the week or the plan changes.
  async GCAL_PUSH_WEEK() {
    const today = ymd(new Date()), to = ymd(addDays(new Date(), 14));
    const items = await weekItems(today, to);
    const hasPlan = items.some((e) => e.kind === "plan");
    const now = Date.now();
    // study time left after the plan's sittings (weekItems takes the sittings out) goes along as "Free study time"
    const events = items.filter((e) => e.kind === "class" || e.kind === "plan" || e.kind === "study")
      .filter((e) => Date.parse(`${e.date}T${e.end}:00`) > now)
      .map((e) => ({ summary: e.kind === "study" ? (hasPlan ? "Free study time" : "Study time") : e.kind === "plan" ? `Study: ${e.title}` : e.title, location: e.sub || "",
        start: `${e.date}T${e.start}:00`, end: `${e.date}T${e.end}:00`, colorId: e.kind === "class" ? "8" : "10", quiet: e.kind === "class",
        description: e.kind === "class" ? "Class time from your CampusPilot Study schedule" : "From your CampusPilot study plan" }));
    const n = await gcal.replaceEvents("week", events, Intl.DateTimeFormat().resolvedOptions().timeZone);
    await chrome.storage.local.set({ gcalWeekAt: Date.now() });
    return { count: n };
  },
  async GCAL_REMOVE_WEEK() { return { count: await gcal.removeEvents("week") }; },
  async CAL_OVERLAY_SET({ on, clean }) {
    const s = await settings();
    await chrome.storage.local.set({ settings: { ...s, ...(on == null ? {} : { calendarOverlay: !!on }), ...(clean == null ? {} : { calendarClean: !!clean }), settingsUpdatedAt: Date.now() } });
    return true;
  },
  // Check courses whose exam dates haven't been looked at for 3 days (a few at a time).
  async EXAMS_STALE() {
    const { exams = {}, snapshot } = await chrome.storage.local.get(["exams", "snapshot"]);
    const s = await settings();
    const stale = (snapshot?.courses || []).filter((c) => !(s.hiddenCourses || []).includes(c.id) && Date.now() - (exams[c.id]?.at || 0) > 3 * 864e5).slice(0, 4);
    for (const c of stale) await actions.EXAMS({ courseId: c.id, refresh: true }).catch(() => {});
    return { checked: stale.length };
  },
  // Every course's upcoming exams (cached; with the student's own additions and removals).
  async ALL_EXAMS({ past = false } = {}) {
    const { exams = {}, examEdits = {}, snapshot } = await chrome.storage.local.get(["exams", "examEdits", "snapshot"]);
    const s = await settings();
    const hidden = new Set(s.hiddenCourses || []);
    const out = [];
    for (const c of snapshot?.courses || []) {
      if (hidden.has(c.id)) continue;
      out.push(...applyExamEdits(c.id, exams[c.id]?.list || [], examEdits[c.id]).map((e) => ({ ...e, courseId: c.id, course: c.code || c.name })));
    }
    return out.filter((e) => past || Date.parse(e.date) > Date.now() - 864e5).sort((a, b) => a.date.localeCompare(b.date));
  },

  // ---------- Gradescope (the student's own work, through their Gradescope login) ----------
  // Gradescope is only read when the student asks (Sync Gradescope): reading it opens a Gradescope tab in the
  // background, so it never happens by itself. Without refresh this answers from the last sync.
  async GS_COURSE({ courseId, refresh = false }) {
    const { uses, canvasLink } = await gradescopeIn(courseId);
    if (!(await gs.hasGsPermission())) return { uses, canvasLink, state: "permission" };
    if (!refresh) {
      const { gsCourseCache = {} } = await chrome.storage.local.get("gsCourseCache");
      return gsCourseCache[courseId] ? { ...gsCourseCache[courseId], uses, canvasLink } : { uses, canvasLink, state: "unsynced" };
    }
    const out = await actions.GS_COURSE_READ({ courseId, uses, canvasLink });
    if (out.state === "ok") {
      const { gsCourseCache = {} } = await chrome.storage.local.get("gsCourseCache");
      await chrome.storage.local.set({ gsCourseCache: { ...gsCourseCache, [courseId]: { ...out, at: Date.now() } } });
    }
    devlog("gradescope", `course ${courseId} synced`, { state: out.state, assignments: out.assignments?.length ?? null });
    return { ...out, at: Date.now() };
  },
  async GS_COURSE_READ({ courseId, uses, canvasLink }) {
    // the course list read in the last minute is reused (syncing several courses in a row reads it once)
    let st = (await chrome.storage.session.get("gsStatus")).gsStatus;
    if (!st || Date.now() - st.at > 60e3) {
      st = { ...(await gs.status()), at: Date.now() };
      if (st.state === "ok" && st.courses?.length) await chrome.storage.session.set({ gsStatus: st }); // never remember an empty list
    }
    const link = await gsLinkFor(courseId, st.courses || []);
    if (st.state !== "ok" && !(link && (await settings()).gradescopeMap?.[courseId])) return { uses, canvasLink, state: st.state };
    if (!link) return { uses, canvasLink, state: "ok", courses: st.courses, gsId: null };
    const list = await gs.assignments(link.id);
    await rememberTurnedIn(courseId, list.assignments);
    return { uses, state: "ok", courses: st.courses, gsId: link.id, gsCourse: link, assignments: list.assignments };
  },
  async GS_ALL_COURSES() {
    if (!(await gs.hasGsPermission())) return { state: "permission" };
    const st = await gs.status();
    if (st.state === "ok") await chrome.storage.session.set({ gsStatus: { ...st, at: Date.now() } });
    return st;
  },
  // Every Gradescope course you pick → one zip: <term>/<course>/<assignment>/… Chrome asks where to save it.
  async GS_EXPORT_ALL({ gsIds }) {
    const st = await gs.status();
    if (st.state !== "ok") throw new Error("Log in to Gradescope first.");
    const picked = st.courses.filter((g) => gsIds.includes(g.id));
    if (!picked.length) throw new Error("Pick at least one course.");
    let added = 0, notSubmitted = 0;
    try {
      const z = await buildZip(`Gradescope - all my work - ${today()}`, [], {
        label: "Zipping Gradescope work", saveAs: true,
        extra: async (id) => {
          const failed = [];
          for (const [i, g] of picked.entries()) {
            try {
              const r = await gs.streamCourse(g.id, {
                prefix: [safeName(g.term || "Other"), safeName(g.short || g.name || g.id)].join("/"),
                addChunk: (path, b64) => zipCall("ZIP_CHUNK", { id, path, b64 }),
                commit: (path) => zipCall("ZIP_COMMIT", { id, path }),
                addUrl: (path, url) => zipCall("ZIP_ADD_URL", { id, path, url }),
                onProgress: (j, n, nm) => progress({ label: `${g.short} (${i + 1}/${picked.length}): ${nm}`, done: j, total: n }),
              });
              added += r.added; notSubmitted += r.skipped.length; failed.push(...r.failed);
            } catch (e) { failed.push({ path: g.short, error: e.message }); }
          }
          return failed;
        },
      });
      return { zip: z.name, added, failed: z.failed.length, courses: picked.length, notSubmitted };
    } finally { await progress(null); }
  },
  async GS_LOGIN() { await gs.openLogin(); return true; },
  async GS_FROM_CANVAS({ courseId }) {
    if (!(await gs.hasGsPermission())) throw new Error("Connect Gradescope first.");
    const { canvasLink } = await gradescopeIn(courseId);
    if (!canvasLink) throw new Error("This course's Canvas menu has no Gradescope link.");
    return gradescopeFromCanvas(courseId, canvasLink);
  },
  async GS_DOWNLOAD({ courseId }) {
    const { gsStatus } = await chrome.storage.session.get("gsStatus");
    const link = await gsLinkFor(courseId, gsStatus?.courses || (await gs.status()).courses || []);
    if (!link) throw new Error("Pick this course's Gradescope course first.");
    const { snapshot } = await chrome.storage.local.get("snapshot");
    const course = snapshot?.courses.find((x) => x.id === courseId);
    let result = null;
    try {
      const z = await buildZip(`Gradescope - ${course?.code || link.short} - ${today()}`, [], {
        label: "Zipping Gradescope work",
        extra: async (id) => {
          result = await gs.streamCourse(link.id, {
            addChunk: (path, b64) => zipCall("ZIP_CHUNK", { id, path, b64 }),
            commit: (path) => zipCall("ZIP_COMMIT", { id, path }),
            addUrl: (path, url) => zipCall("ZIP_ADD_URL", { id, path, url }),
            onProgress: (i, n, nm) => progress({ label: `Gradescope: ${nm}`, done: i, total: n }),
          });
          return result.failed;
        },
      });
      return { zip: z.name, added: result?.added || 0, failed: result?.failed.length || 0, notSubmitted: result?.skipped.length || 0, downloadId: z.downloadId };
    } finally { await progress(null); }
  },

  async GRADE_DATA({ courseId, skipSyllabus = false }) {
    const c = await client();
    const data = await c.gradeData(courseId);
    const html = data.syllabusHtml;
    delete data.syllabusHtml;
    data.checked = [];
    if (skipSyllabus || (data.weighted && data.groups.some((g) => g.weight > 0))) return data;
    let w = parseSyllabusWeights(data.syllabus);
    if (w.length) { data.syllabusWeights = w; data.weightSource = { kind: "tab", name: "the Syllabus page" }; return data; }
    if (data.syllabus.trim()) data.checked.push({ name: "Syllabus page", found: 0 });
    try {
      await progress({ label: "Looking for your syllabus" });
      const { sources, notes } = await syllabusSources(c, courseId, html);
      data.checked.push(...notes);
      for (const src of sources.slice(0, 10)) {
        let text = src.text;
        if (src.kind === "file") {
          await progress({ label: `Reading ${src.name}` });
          try { text = (await readFileRemote(src.file)).text; }
          catch (e) { data.checked.push({ name: src.name, error: e.message, file: true }); data.needsFileAccess = true; continue; }
        }
        w = parseSyllabusWeights(text);
        data.checked.push({ name: src.name, found: w.length, readable: (text || "").replace(/\s/g, "").length > 200 });
        if (w.length) { data.syllabusWeights = w; data.weightSource = { kind: src.kind, name: src.name, via: src.via }; break; }
      }
      data.syllabusFound = sources.map((x) => x.name);
    } finally { await progress(null); }
    return data;
  },

  // The syllabus for "Read the weights with my AI": text of each source, plus the file itself when it has no typed text.
  async SYLLABUS_FOR_AI({ courseId }) {
    const c = await client();
    const course = await c.course(courseId);
    const { sources } = await syllabusSources(c, courseId, course.syllabus_body || "");
    const texts = [], files = [];
    const tab = stripHtml(course.syllabus_body || "");
    for (const src of sources.slice(0, 4)) {
      if (src.kind === "page") { texts.push({ name: src.name, text: src.text.slice(0, 40000) }); continue; }
      let a = null;
      try { a = await readFileRemote(src.file); } catch { /* attach instead */ }
      if (a && !a.needsFile && (a.text || "").length > 300) texts.push({ name: src.name, text: a.text.slice(0, 60000) });
      else files.push({ url: src.file.url, name: src.file.name, size: src.file.size });
    }
    if (tab.trim()) texts.push({ name: "Syllabus page", text: tab.slice(0, 40000) });
    return { course: course.name, texts, files };
  },

  // The syllabus FILE, wherever it lives (linked from the Syllabus page, in a module, in Files); the Syllabus page
  // only when there's no file. The student's own pick always wins (Syllabus ⋯ › Choose the syllabus file).
  async SYLLABUS_FILE({ courseId, refresh = false }) {
    const s = await settings();
    const base = String(s.canvasUrl || "").replace(/\/$/, "");
    const pick = (s.syllabusPick || {})[courseId];
    if (pick?.id) return { kind: "file", id: pick.id, name: pick.name, url: `${base}/courses/${courseId}/files/${pick.id}`, picked: true };
    const { syllabusFile = {} } = await chrome.storage.local.get("syllabusFile");
    const hit = syllabusFile[courseId];
    if (!refresh && hit && Date.now() - hit.at < 3 * 864e5) return hit.r;
    const c = await client();
    const course = await c.course(courseId).catch(() => null);
    const { sources } = await c.syllabusSources(courseId, course?.syllabus_body || "").catch(() => ({ sources: [] }));
    const f = sources.find((x) => x.kind === "file");
    const r = f ? { kind: "file", id: f.file.id, name: f.file.name, url: `${base}/courses/${courseId}/files/${f.file.id}`, via: f.via }
      : { kind: "page", url: `${base}/courses/${courseId}/assignments/syllabus`, empty: !stripHtml(course?.syllabus_body || "").trim() };
    syllabusFile[courseId] = { at: Date.now(), r };
    await chrome.storage.local.set({ syllabusFile });
    return r;
  },
  // Files the student can pick as the syllabus: documents, syllabus-named ones first.
  async SYLLABUS_CHOICES({ courseId }) {
    const c = await client();
    const files = (await c.files(courseId).catch(() => [])) || [];
    return files.filter((f) => !f.locked_for_user && (/pdf|wordprocessing|msword|text\/plain/i.test(f["content-type"] || "") || /\.(pdf|docx?|txt)$/i.test(f.display_name || "")))
      .map((f) => ({ id: f.id, name: f.display_name, at: f.updated_at || f.created_at || "" }))
      .sort((a, b) => (/syllab/i.test(b.name) - /syllab/i.test(a.name)) || String(b.at).localeCompare(String(a.at))).slice(0, 80);
  },

  async SHOW_DOWNLOAD({ id }) { chrome.downloads.show(id); return true; },

  async DOWNLOAD_FILES({ files, label = "Downloading files", onlyNew = true }) {
    try { return await downloadAll(files, label, { onlyNew }); } finally { await progress(null); }
  },

  async LIBRARY_STATS() {
    const { libraryMeta = {} } = await chrome.storage.local.get("libraryMeta");
    return { ...(await lib.libraryStats()), meta: libraryMeta };
  },

  async LIBRARY_CLEAR() {
    await lib.clearLibrary();
    await chrome.storage.local.remove("libraryMeta");
    return true;
  },

  // ---------- curating (lib/curator.js) ----------
  // A lecture the student opened: its practice is made first.
  async CURATE_FRONT({ courseId, lecture }) { return curator.front(courseId, lecture); },
  // More rounds for a lecture the student is working on (next rounds ahead, fresh questions for items they've seen).
  async CURATE_ADD({ jobs = [], front = false }) { return curator.addJobs(jobs, { front }); },
  async CURATE_DROP({ key }) { await curator.dropLecture(key); return true; },
  async CURATE_REFRESH({ force = true } = {}) { curator.forgetLectures(); await curator.refresh({ force }); return true; },
  async CURATE_SUMMARY() { return curator.summary(); },
  // Developer log (Settings › Advanced): the whole thing as text, or cleared
  async DEV_LOG() {
    // plus each lecture's checklist and how many questions it has, so a thin or odd lecture can be traced back
    const { checklists = {} } = await chrome.storage.local.get("checklists");
    const qs = await allQuestions().catch(() => []);
    const count = {};
    for (const q of qs) if (q.lectureKey) { const c = (count[q.lectureKey] ||= {}); c[q.type] = (c[q.type] || 0) + 1; }
    const lines = [];
    for (const [key, r] of Object.entries(checklists).sort((a, b) => (b[1].at || 0) - (a[1].at || 0))) {
      lines.push(`${"-".repeat(60)}\n${key} "${r.lecture?.title || ""}" | ready: ${r.ready ?? "(older)"} | pages ${r.pageCount || "?"} | questions ${JSON.stringify(count[key] || {})}`);
      lines.push(`rounds: ${(r.parts || []).map((p) => `${p.n}: ${p.items.join(",")}`).join(" | ")}`);
      lines.push(`made: ${JSON.stringify(r.generated || {})} | coverage: ${JSON.stringify(r.coverage || {})}`);
      for (const sec of r.cl?.sections || []) {
        lines.push(`## ${sec.title}`);
        for (const it of sec.items || []) {
          lines.push(`  ${it.id} [${it.kind || ""}] p${(it.slides || []).join(",")}: ${it.text}`);
          for (const ru of it.rules || []) lines.push(`      ${ru.id}${ru.key ? " KEY" : ""}${ru.bad ? ` REJECTED (${ru.bad})` : ""}: ${ru.text}  || Q: ${ru.cue || ""}`);
        }
      }
    }
    return `${await logText()}\n${"=".repeat(60)}\nCHECKLISTS (${Object.keys(checklists).length})\n${lines.join("\n")}\n`;
  },
  async DEV_LOG_CLEAR() { await clearLog(); return true; },
  // Study plan: assignments whose time isn't estimated yet (or whose due date changed) are sized in the background.
  async PLAN_SIZES({ refs = [] }) { return curator.sizeAssignments(refs); },

  // Each course's list is saved (here and in the student's Drive app folder), so the tab shows it at once and works
  // when Canvas is slow or logged out. A saved list older than a few minutes is refreshed in the background, and the
  // panel hears LECTURES_CHANGED if anything moved. Only a course never listed before waits for Canvas.
  async LECTURES({ courseId, fresh = false }) {
    const { lectureLists = {}, lectureChecked = {} } = await chrome.storage.local.get(["lectureLists", "lectureChecked"]);
    const saved = lectureLists[courseId];
    let list;
    if (saved?.list && !fresh) {
      list = saved.list;
      devlog("lectures", `course ${courseId}: showing saved list (${list.length})`, { ageMin: Math.round((Date.now() - (lectureChecked[courseId] || 0)) / 60e3) });
      if (Date.now() - (lectureChecked[courseId] || 0) > LECTURES_FRESH) refreshLectures(courseId).catch(() => {});
    } else {
      try { list = await refreshLectures(courseId); } catch (e) { if (!saved?.list) throw e; list = saved.list; }
    }
    const { seenLectures = [] } = await chrome.storage.local.get("seenLectures");
    const docs = Object.fromEntries((await lib.docsForCourse(courseId).catch(() => [])).map((d) => [d.key, d]));
    return [...list, ...(await hubLectures(courseId)), ...(await uploadLectures(courseId))].map((l) => {
      const d = docs[l.doc_key];
      return {
        ...l, is_new: !seenLectures.includes(l.key),
        saved: !!d, visual: !!d?.visual, no_text: !!d?.analysis?.noTextPages?.length, scanned: !!d?.analysis?.scanned,
        pages: d?.analysis?.pageCount || d?.cells || null, unit: d?.analysis?.unit || (d?.cells ? "cell" : null),
      };
    });
  },

  // The start of each item's text (to sort it): read once, kept in the library (so setting it up later is quicker).
  // The text of one item (a practice exam whose format is read for "Practice exam › Like …").
  async LECTURE_TEXT({ courseId, lecture, max = 14000 }) {
    if (!lecture || (lecture.type === "File" && (lecture.size || 0) > 40e6) || !studyable(lecture)) return { text: "" };
    const d = await ensureLecture(await client(), courseId, lecture);
    return { text: String(d?.text || "").replace(/[ \t]+/g, " ").trim().slice(0, Math.min(40000, max)) };
  },
  async LECTURE_SNIPPETS({ courseId, lectures = [] }) {
    const c = await client();
    const out = [];
    for (const l of lectures.slice(0, 20)) {
      try {
        if ((l.type === "File" && (l.size || 0) > 40e6) || !studyable(l)) { out.push(null); continue; }
        const d = await ensureLecture(c, courseId, l);
        out.push({ text: String(d?.text || "").replace(/\s+/g, " ").trim().slice(0, 1500), pages: d?.analysis?.pageCount || d?.cells || null, unit: d?.analysis?.unit || null });
      } catch { out.push(null); }
    }
    return out;
  },

  async MARK_SEEN({ keys }) {
    const { seenLectures = [] } = await chrome.storage.local.get("seenLectures");
    await chrome.storage.local.set({ seenLectures: [...new Set([...seenLectures, ...keys])].slice(-5000) });
    return true;
  },

  // One lecture → text, or (for slides/PDFs) the file downloaded so it can be attached in an AI chat.
  async LECTURE_CONTENT({ courseId, lecture }) {
    const c = await client();
    const res = await c.lectureContent(courseId, lecture);
    if (res.file) {
      const { snapshot } = await chrome.storage.local.get("snapshot");
      const course = snapshot?.courses.find((x) => x.id === courseId);
      await downloadAll([{ ...res.file, course: course?.code || course?.name || courseId, folder: `Lectures/${lecture.module}` }], "Downloading lecture file");
      await progress(null);
    }
    return res;
  },

  // The in-page "Quiz me" buttons hand a lecture to the panel through session storage.
  async QUEUE_LECTURE(req) {
    await chrome.storage.session.set({ queuedLecture: { ...req, at: Date.now() } });
    return true;
  },

  // ---------- JupyterHub ----------
  // Each course can have its own hub. Every call names the hub, and only hubs the student connected are ever opened.
  async JUPYTER_STATUS({ hub }) {
    hub = await checkHub(hub);
    const st = await hubApi.status(hub);
    const { jupyterState = {} } = await chrome.storage.local.get("jupyterState");
    jupyterState[hub] = { ...st, checked_at: Date.now() };
    await chrome.storage.local.set({ jupyterState });
    return st;
  },
  async JUPYTER_LOGIN({ hub }) { await hubApi.openLogin(await checkHub(hub)); return true; },
  async JUPYTER_START({ hub }) {
    hub = await checkHub(hub);
    await progress({ label: "Starting your Jupyter server (can take a minute)…" });
    try { return await hubApi.startServer(hub); } finally { await progress(null); }
  },
  // Which hub does this course use? Looks at the course's modules and assignment pages for Jupyter links (any site).
  async JUPYTER_DETECT({ courseId }) {
    const r = await jupyterScan(courseId);
    return { hubs: r.hubs, canvasLink: r.canvasLink, found: r.found };
  },
  async JUPYTER_FROM_CANVAS({ link }) {
    const r = await hubFromCanvas(link);
    if (r.hub) {
      // close the tab it opened (it's only needed to learn the address)
      for (const t of await chrome.tabs.query({}).catch(() => [])) if (hubFromLink(t.url || "") === r.hub && !t.active) chrome.tabs.remove(t.id).catch(() => {});
    }
    return r;
  },
  async JUPYTER_FIND_LINKS({ hub, courseId }) {
    const s = await settings();
    hub = await checkHub(hub);
    const isMatch = (u) => isGitPullLink(u, hub);
    const out = [];
    if (s.canvasUrl && courseId) {
      const c = await client();
      for (const l of await c.gitPullLinks(courseId, isMatch).catch(() => [])) out.push(l);
    }
    for (const url of s.jupyterPullLinks || []) if (isMatch(url) && !out.some((l) => l.url === url)) out.push({ url, title: "Added by you" });
    return out;
  },
  async JUPYTER_PULL({ hub, links }) {
    hub = await checkHub(hub);
    const safe = links.filter((u) => isGitPullLink(u, hub)); // only ever opens links on that course's own hub
    try {
      return await hubApi.pullLatest(hub, safe, (i, n) => progress({ label: "Getting the latest course files", done: i, total: n }));
    } finally { await progress(null); }
  },
  async JUPYTER_SCAN({ hub }) {
    hub = await checkHub(hub);
    const server = await serverFor(hub);
    await progress({ label: "Listing your Jupyter files…" });
    try {
      const r = await hubApi.scan(hub, server);
      // remembered so lecture notebooks can show up in the course's lecture list
      const { jupyterScans = {} } = await chrome.storage.local.get("jupyterScans");
      jupyterScans[hub] = { files: r.files, at: Date.now() };
      await chrome.storage.local.set({ jupyterScans });
      return r;
    } finally { await progress(null); }
  },
  // files: [{path, size, last_modified}] from the scan → one zip per top-level folder
  async JUPYTER_DOWNLOAD({ hub, files, onlyNew = true }) {
    hub = await checkHub(hub);
    const serverBase = await serverFor(hub);
    const idx = await zipIndex();
    const key = (p) => `j:${serverBase}:${p}`;
    const version = (f) => `${f.last_modified || ""}|${f.size ?? ""}`;
    const todo = onlyNew ? files.filter((f) => idx[key(f.path)] !== version(f)) : files;
    const groups = new Map();
    for (const f of todo) {
      const top = f.path.includes("/") ? f.path.split("/")[0] : "Home folder";
      if (!groups.has(top)) groups.set(top, []);
      groups.get(top).push(f);
    }
    const zips = [];
    let done = 0, failed = 0;
    try {
      for (const [top, list] of groups) {
        const host = new URL(hub).host.split(".")[0];
        const z = await buildZip(`Jupyter - ${host} - ${top} - ${today()}${onlyNew && list.length < files.length ? " (new & changed)" : ""}`, [], {
          label: `Zipping ${top}`,
          extra: async (id) => {
            const r = await hubApi.streamFiles(hub, serverBase, list.map((f) => f.path), {
              addChunk: (p, b64) => zipCall("ZIP_CHUNK", { id, path: inner(p), b64 }),
              commit: (p) => zipCall("ZIP_COMMIT", { id, path: inner(p), date: list.find((f) => f.path === p)?.last_modified }),
              onProgress: (i, n) => progress({ label: `Zipping ${top}`, done: i, total: n }),
            });
            return r.failed.map((x) => ({ path: x.path, error: x.error }));
          },
        });
        // Paths inside the zip: drop the top folder name (the zip is named after it)
        function inner(p) { return top === "Home folder" ? p : p.split("/").slice(1).join("/"); }
        const bad = new Set(z.failed.map((x) => x.path));
        for (const f of list) if (!bad.has(f.path)) idx[key(f.path)] = version(f);
        done += list.length - bad.size; failed += bad.size;
        zips.push(z.name);
      }
    } finally { await saveZipIndex(idx); await progress(null); }
    return { done, skipped: files.length - todo.length, failed, zips };
  },
  // files: [{path, last_modified}]; with onlyNew, notebooks unchanged since they were last sent are skipped.
  async JUPYTER_READ({ hub, files, onlyNew = true }) {
    hub = await checkHub(hub);
    const serverBase = await serverFor(hub);
    const { jupyterSent = {} } = await chrome.storage.local.get("jupyterSent");
    const key = (p) => `${serverBase}:${p}`;
    const todo = onlyNew ? files.filter((f) => jupyterSent[key(f.path)] !== (f.last_modified || "")) : files;
    if (!todo.length) return { docs: [], unchanged: files.length };
    await progress({ label: `Reading ${todo.length} files…` });
    try {
      const raw = await hubApi.readFiles(hub, serverBase, todo.map((f) => f.path));
      // Plot outputs become attachable image files (capped so a bundle stays reasonable).
      let totalFigs = 0;
      const docs = raw.map((r) => {
        if (r.skipped) return r;
        const images = [];
        const base = r.path.split("/").pop().replace(/\.ipynb$/, "");
        const figure = (cellNo, outNo, mime, data) => {
          if (images.length >= 30 || totalFigs >= 120 || data.length > 3e6) return null;
          const ext = mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : "svg";
          const name = `${base} - cell ${cellNo}${outNo > 1 ? `.${outNo}` : ""}.${ext}`;
          images.push({ name, mime, data, base64: ext !== "svg" });
          totalFigs++;
          return name;
        };
        return {
          path: r.path, last_modified: r.last_modified,
          status: key(r.path) in jupyterSent ? "changed" : "new",
          text: r.notebook ? nbToMarkdown(r.content, { figure }) : "```\n" + r.content.slice(0, 200000) + "\n```",
          images,
        };
      });
      for (const d of docs) if (d.text) jupyterSent[key(d.path)] = d.last_modified || "";
      await chrome.storage.local.set({ jupyterSent });
      return { docs, unchanged: files.length - todo.length };
    } finally { await progress(null); }
  },

  async SHOW_DOWNLOADS() { chrome.downloads.showDefaultFolder(); return true; },

  // ---------- Google Calendar ----------
  // Calendar and sync share one Google sign-in; revoking would end both, so turning one off only forgets it here.
  async GCAL_STATUS() {
    const { gcalEmail, gcalOff } = await chrome.storage.local.get(["gcalEmail", "gcalOff"]);
    return { connected: !gcalOff && (await gcal.isConnected()), email: gcalEmail || null };
  },
  async GCAL_CONNECT() {
    const { email } = await gcal.connect();
    await chrome.storage.local.set({ gcalEmail: email, gcalOff: false });
    return { connected: true, email };
  },
  async GCAL_DISCONNECT() {
    const { syncAccount } = await chrome.storage.local.get("syncAccount");
    if (!syncAccount) await gcal.disconnect();
    await chrome.storage.local.set({ gcalOff: true });
    await chrome.storage.local.remove("gcalEmail");
    return { connected: false };
  },
  async GCAL_PUSH_DEADLINES() {
    const { snapshot } = await chrome.storage.local.get("snapshot");
    if (!snapshot) throw new Error("Sync Canvas first.");
    const events = openWork(snapshot).filter((a) => !a.overdue).map((a) => ({
      summary: `Due: ${a.course}: ${a.name}`,
      description: `${a.points ?? "?"} pts\n${a.url}`,
      start: new Date(Date.parse(a.due_at) - 30 * 60e3).toISOString(),
      end: a.due_at,
    }));
    return { count: await gcal.replaceEvents("deadline", events, tz()) };
  },
  async UPDATE_CHECK() {
    const r = await checkForUpdate();
    return r; // when one is found, Chrome downloads it and onUpdateAvailable applies it
  },
  async GCAL_REMOVE({ kind }) { return { count: await gcal.removeEvents(kind) }; },
};

// ---------- keep working when the panel closes ----------
// The side panel says it's open with a "panel" connection (and a message every 20 seconds, which also keeps this
// service worker awake). When the last one closes while Gemini is working through a list, a small pinned tab takes
// over (sidepanel.html?worker) and closes itself when the list is done; opening the panel again takes it back.
const panelPorts = new Set();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "panel") return;
  panelPorts.add(port);
  closeWorker();
  port.onMessage.addListener(() => {}); // the panel's heartbeat
  port.onDisconnect.addListener(() => { panelPorts.delete(port); setTimeout(() => maybeWorker().catch(() => {}), 1500); });
});
// Curating runs here in the background now (lib/curator.js), so no hidden panel tab is opened when the panel closes.
async function maybeWorker() { await closeWorker(); }
async function closeWorker() {
  const { workerTab } = await chrome.storage.session.get("workerTab");
  if (!workerTab) return;
  await chrome.storage.session.remove("workerTab");
  await chrome.tabs.remove(workerTab).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Must run synchronously inside the click's message handler to keep the user gesture.
  if (msg?.type === "OPEN_PANEL") {
    if (sender?.tab?.id) chrome.sidePanel.open({ tabId: sender.tab.id }).catch(() => {});
    if (msg.payload?.lecture || msg.payload?.module || msg.payload?.action) chrome.storage.session.set({ queuedLecture: { ...msg.payload, at: Date.now() } });
    sendResponse({ ok: true });
    return false;
  }
  const fn = actions[msg?.type];
  if (!fn) return false;
  fn(msg.payload || {})
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => { progress(null); logError(`bg:${msg.type}`, err); sendResponse({ ok: false, error: err.message || String(err) }); });
  return true;
});
self.addEventListener("unhandledrejection", (e) => logError("bg", e.reason));
self.addEventListener("error", (e) => logError("bg", e.error || e.message));

chrome.runtime.onInstalled.addListener(async () => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  chrome.alarms.create("refresh", { periodInMinutes: 120 });
  const { snapshot } = await chrome.storage.local.get("snapshot");
  updateBadge(snapshot);
  // 5.16: "Badges on course cards" became the two card options under Appearance (grade, what's due).
  const s = await settings();
  // 5.18: Gradescope and Jupyter notebooks are optional connections; whoever used them keeps them on.
  const conn = migrateConn(s, { gsPermission: await gs.hasGsPermission().catch(() => false) });
  if (conn) await actions.SAVE_SETTINGS({ conn });
  if (s.cardBadges === false) await actions.SAVE_SETTINGS({ cardBadges: true, look: { ...(s.look || {}), showGrade: false, showDue: false } });
});

// What kind of file each module item is (an .mp3 isn't study material, a PDF is): courses that hide their Files page
// don't say in the module list, so each unknown file is looked up once and remembered (fileMeta).
// A lecture is the actual file, not the Canvas item that points to it. A Canvas page that's mostly links to files
// ("Slides for this week: Lecture 3, Lecture 4") is never studied itself: each file it links becomes its own lecture,
// in the page's module, so questions point to the real file and slide. Lecture files that only sit in Files (no
// module) are listed too. A file reached two ways counts once. Pages are read once per change (cached by version).
const LINKED_LECTURE = /\b(lecture|lec\.?\s*\d|class\s*\d|slides?|notes|week\s*\d|session\s*\d|chapter|ch\.?\s*\d|unit\s*\d|topic)\b/i;
// ---------- lecture lists ----------
const LECTURES_FRESH = 10 * 60e3;
const listing = new Map(); // courseId → the Canvas read in progress, shared by everyone who asks meanwhile
/** Reads a course's lecture list from Canvas and saves it. Only one read per course at a time. */
function refreshLectures(courseId) {
  if (listing.has(courseId)) return listing.get(courseId);
  const t0 = Date.now();
  devlog("lectures", `checking course ${courseId} on Canvas`);
  const run = (async () => {
    const c = await client();
    const raw = await c.lectures(courseId);
    // Logged out of Canvas looks like a course with nothing in it (Canvas answers 401 and that area reads as empty):
    // check, so a good saved list is never replaced by an empty one. c.self() throws "Not signed in to Canvas…".
    if (!raw.length) await c.self();
    const list = await expandLinkPages(c, courseId, raw);
    await fillFileTypes(c, list).catch(() => {});
    const { lectureLists = {}, lectureChecked = {} } = await chrome.storage.local.get(["lectureLists", "lectureChecked"]);
    const before = lectureLists[courseId]?.list;
    const same = before && JSON.stringify(before) === JSON.stringify(list);
    const patch = { lectureChecked: { ...lectureChecked, [courseId]: Date.now() } };
    // only a real change is written to the synced list (so a check that finds nothing new doesn't start a sync)
    if (!same) patch.lectureLists = { ...lectureLists, [courseId]: { at: Date.now(), list } };
    await chrome.storage.local.set(patch);
    if (before && !same) chrome.runtime.sendMessage({ type: "LECTURES_CHANGED", courseId }).catch(() => {});
    devlog("lectures", `course ${courseId}: ${list.length} items`, { ms: Date.now() - t0, changed: !same, modules: raw.length });
    return list;
  })().catch((e) => { devlog("lectures", `course ${courseId} failed`, { ms: Date.now() - t0, error: e.message }); throw e; }).finally(() => listing.delete(courseId));
  listing.set(courseId, run);
  return run;
}
/** Runs fn over items, a few at a time, keeping their order. */
async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

async function expandLinkPages(c, courseId, list) {
  const { pageLinks = {} } = await chrome.storage.local.get("pageLinks"); // { "course:page": { v, links: [file info], rest } }
  const pages = await c.pagesList(courseId).catch(() => []);
  const version = Object.fromEntries((pages || []).map((p) => [p.url, p.updated_at || p.created_at || ""]));
  let changed = false;
  const out = [], haveFile = new Set(list.filter((l) => l.type === "File" && l.file_id).map((l) => Number(l.file_id)));
  const seenFile = new Set();
  const base = String((await settings()).canvasUrl || "").replace(/\/$/, "");
  const fileItem = (f, { module, module_id, module_index, order, via, title }) => ({
    key: `${courseId}:file:${f.id}`, course_id: courseId, module, module_id, module_index, title: title || String(f.display_name || "").replace(/\.[a-z0-9]{2,5}$/i, ""),
    type: "File", page_url: null, file_id: f.id, file_type: f["content-type"] || null, file_name: f.display_name || null,
    url: `${base}/courses/${courseId}/files/${f.id}`, doc_key: `${courseId}:F:${f.id}`, date: f.created_at || null, order,
    is_lecture: LINKED_LECTURE.test(title || f.display_name || "") || LINKED_LECTURE.test(module || ""), via,
  });
  // pages not read yet (or changed since): read a few at a time, each page's linked files a few at a time too
  const toRead = list.filter((l) => l.type === "Page" && l.page_url && pageLinks[`${courseId}:${l.page_url}`]?.v !== (version[l.page_url] || ""));
  await mapLimit([...new Map(toRead.map((l) => [l.page_url, l])).values()], 4, async (l) => {
    const p = await c.page(courseId, l.page_url).catch(() => null);
    if (!p) return; // not readable right now: tried again next time
    const body = p.body || "";
    // links to files (not pictures shown in the page), with their link text
    const links = [];
    for (const m of body.matchAll(/<a\b[^>]*href="[^"]*\/files\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const id = Number(m[1]);
      if (!links.some((x) => x.id === id)) links.push({ id, text: stripHtml(m[2]).trim().slice(0, 140) });
    }
    const all = stripHtml(body).replace(/\s+/g, " ").trim();
    const linkText = links.reduce((a, x) => a + x.text.length, 0);
    const metas = (await mapLimit(links.slice(0, 40), 4, async (x) => {
      const f = await c.file(x.id).catch(() => null);
      return f ? { id: f.id, display_name: f.display_name, "content-type": f["content-type"], created_at: f.created_at, locked_for_user: !!f.locked_for_user, text: x.text } : null;
    })).filter(Boolean);
    pageLinks[`${courseId}:${l.page_url}`] = { v: version[l.page_url] || "", links: metas, rest: Math.max(0, all.length - linkText) };
    changed = true;
  });
  for (const l of list) {
    if (l.type === "File") {
      if (seenFile.has(Number(l.file_id))) continue; // the same file in two modules: once
      seenFile.add(Number(l.file_id));
      out.push(l); continue;
    }
    if (l.type !== "Page") { out.push(l); continue; }
    const info = pageLinks[`${courseId}:${l.page_url}`];
    if (!info) { out.push(l); continue; }
    // mostly links: a page whose own text is short next to what it links to
    const hub = info.links.length >= 2 ? info.rest < 600 || info.rest < info.links.length * 150 : info.links.length === 1 && info.rest < 250;
    if (!hub) { out.push(l); continue; }
    out.push({ ...l, link_hub: true });
    let k = 0;
    for (const f of info.links) {
      const x = f;
      if (haveFile.has(x.id) || seenFile.has(x.id) || f.locked_for_user) continue;
      seenFile.add(x.id);
      out.push(fileItem(f, { module: l.module, module_id: l.module_id, module_index: l.module_index, order: l.order + (++k) / 100, via: l.title, title: x.text && !/^(here|link|slides?|pdf|download|click here)$/i.test(x.text) ? x.text : null }));
    }
  }
  // lecture files only in Files (not in any module or linked page)
  const files = await c.files(courseId).catch(() => []);
  for (const f of files || []) {
    if (seenFile.has(Number(f.id)) || haveFile.has(Number(f.id)) || f.locked_for_user || f.hidden_for_user) continue;
    if (!LINKED_LECTURE.test(f.display_name || "")) continue;
    if (!/pdf|presentation|powerpoint|wordprocessing|msword/i.test(f["content-type"] || "") && !/\.(pdf|pptx|docx)$/i.test(f.display_name || "")) continue;
    seenFile.add(Number(f.id));
    out.push(fileItem(f, { module: "Files", module_id: null, module_index: 999, order: 999000, via: "Files" }));
  }
  if (changed) {
    const keep = Object.entries(pageLinks).slice(-3000);
    await chrome.storage.local.set({ pageLinks: Object.fromEntries(keep) });
  }
  return out.sort((a, b) => (Date.parse(b.date || 0) - Date.parse(a.date || 0)) || (b.order - a.order));
}

// Where the syllabus is: the file the student picked first (Syllabus ⋯ › Choose the syllabus file), then what
// CampusPilot found, syllabus files ahead of pages (lib/canvas.js › rankSyllabusSources).
async function syllabusSources(c, courseId, html) {
  const r = await c.syllabusSources(courseId, html);
  const pick = ((await settings()).syllabusPick || {})[courseId];
  if (pick?.id) {
    const f = await c.file(pick.id).catch(() => null);
    if (f && !f.locked_for_user) r.sources = [{ kind: "file", name: f.display_name, via: "picked by you", file: { id: f.id, name: f.display_name, url: f.url, size: f.size, type: f["content-type"] || "" } }, ...r.sources.filter((x) => x.file?.id !== f.id)];
  }
  return r;
}

async function fillFileTypes(c, list) {
  const { fileMeta = {} } = await chrome.storage.local.get("fileMeta");
  let changed = false, asked = 0;
  for (const l of list) {
    if (l.type !== "File" || l.file_type || !l.file_id) continue;
    let m = fileMeta[l.file_id];
    if (!m && asked < 60) {
      asked++;
      const f = await c.file(l.file_id).catch(() => null);
      m = { type: f?.["content-type"] || "", name: f?.display_name || f?.filename || "", at: Date.now() };
      if (f) { fileMeta[l.file_id] = m; changed = true; }
    }
    if (m) { l.file_type = m.type || null; l.file_name = m.name || l.file_name || null; }
  }
  if (changed) {
    const keep = Object.entries(fileMeta).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 5000);
    await chrome.storage.local.set({ fileMeta: Object.fromEntries(keep) });
  }
}

// Video speed also runs on other websites (lecture-video players, YouTube, audio files) once the student allows
// every website: registered only while that permission is there.
async function syncSpeedScripts() {
  const s = await settings();
  const want = [];
  // Home › "Video speed": one switch, on every website (Canvas has it built in when the switch is on).
  if (s.videoSpeedOn === true) {
    for (const o of ["https://*/*", "http://*/*"]) if (await chrome.permissions.contains({ origins: [o] }).catch(() => false)) want.push(o);
    if (await chrome.extension.isAllowedFileSchemeAccess().catch(() => false)) want.push("file:///*");
  }
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: ["sp-speed"] }).catch(() => []);
  if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: ["sp-speed"] }).catch(() => {});
  const all = [...new Set(want)];
  if (all.length) await chrome.scripting.registerContentScripts([{ id: "sp-speed", matches: all, js: ["content/speed.js"], allFrames: true, matchOriginAsFallback: true, runAt: "document_idle", persistAcrossSessions: true }]).catch(async () => {
    // older Chrome without matchOriginAsFallback
    await chrome.scripting.registerContentScripts([{ id: "sp-speed", matches: all, js: ["content/speed.js"], allFrames: true, runAt: "document_idle", persistAcrossSessions: true }]).catch(() => {});
  });
}
chrome.permissions.onAdded.addListener(() => syncSpeedScripts());
chrome.permissions.onRemoved.addListener(() => syncSpeedScripts());
chrome.runtime.onStartup?.addListener(() => syncSpeedScripts());
chrome.runtime.onInstalled.addListener(() => syncSpeedScripts());
// A brand-new install gets the first-run tour in the panel (sidepanel/tour.js); updates don't.
chrome.runtime.onInstalled.addListener((d) => { if (d.reason === "install") chrome.storage.local.set({ freshInstall: true }); });
// 6.5.1: the Dim and Paper themes are gone (Dim → Dark, Paper → Canvas's own look), and video speed control is one
// switch on Home that works on every website. Students who already had it on every website keep it on.
chrome.runtime.onInstalled.addListener(async (d) => {
  if (d.reason !== "update" || !d.previousVersion || !/^([0-5]\.|6\.[0-4]\.|6\.5\.0$)/.test(d.previousVersion)) return;
  const s = await settings();
  const patch = {};
  const t = s.look?.theme;
  if (t === "dim" || t === "paper") patch.look = { ...s.look, theme: t === "dim" ? "dark" : "default" };
  if (s.look?.withOthers != null) patch.look = { ...(patch.look || s.look), withOthers: undefined };
  patch.videoSpeedOn = !!(s.videoSpeedEverywhere && s.videoSpeedOn !== false);
  await actions.SAVE_SETTINGS(patch);
});

// Sync every 30 minutes, and shortly after anything worth syncing changes on this computer.
chrome.alarms.create("gsync", { periodInMinutes: 30 });
chrome.alarms.create("gscheck", { periodInMinutes: 15 }); // turned in on Gradescope? (does nothing unless Gradescope is on)
// Turned something in on Gradescope? The course page (or the submission page you land on) is read right then,
// in that same tab, so "Not turned in" disappears without waiting for the next check.
{
  const lastRead = new Map();
  chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
    if (info.status !== "complete") return;
    const m = String(tab.url || "").match(/^https:\/\/www\.gradescope\.com\/courses\/(\d+)/);
    if (!m || Date.now() - (lastRead.get(m[1]) || 0) < 20e3) return;
    lastRead.set(m[1], Date.now());
    try {
      if (!(await gs.hasGsPermission())) return;
      const { snapshot } = await chrome.storage.local.get("snapshot");
      const s = await settings();
      const map = s.gradescopeMap || {};
      let courseId = Object.keys(map).find((k) => map[k] === m[1]);
      if (!courseId) {
        const short = (tab.title || "").replace(/\s*[|·-]\s*Gradescope.*$/i, "").trim();
        const hit = (snapshot?.courses || []).find((c) => gs.matchCourse(c, [{ id: m[1], short, name: "", term: "" }]));
        courseId = hit?.id;
      }
      if (courseId == null) return;
      const c = (snapshot?.courses || []).find((x) => String(x.id) === String(courseId));
      if (!c || !connOn(s, "gradescope", c.id)) return;
      const list = await gs.assignmentsInTab(tabId, m[1]);
      if (list?.assignments?.length) await rememberTurnedIn(c.id, list.assignments);
    } catch {}
  });
}
let syncTimer = null;
// Google Calendar: My week follows changes (a couple of minutes later, so a burst of edits is one update).
let gcalWeekTimer = null;
function gcalWeekSoon() {
  clearTimeout(gcalWeekTimer);
  gcalWeekTimer = setTimeout(async () => {
    const s = await settings();
    const { gcalOff } = await chrome.storage.local.get("gcalOff");
    if (!s.gcalWeekSync || gcalOff || !(await gcal.isConnected())) return;
    actions.GCAL_PUSH_WEEK().catch(() => {});
  }, 120e3);
}
chrome.storage.local.onChanged.addListener((ch) => {
  if (ch.settings) {
    const o = ch.settings.oldValue || {}, n = ch.settings.newValue || {};
    if (o.videoHost !== n.videoHost || o.videoSpeedOn !== n.videoSpeedOn) syncSpeedScripts();
  }
  // Plan pieces without their own time get stamped when they change here (so the newest copy wins when syncing).
  const stamp = gsync.STAMPED.filter((k) => k in ch);
  if (stamp.length && !gsync.isApplying()) chrome.storage.local.get("syncStamps").then(({ syncStamps = {} }) => {
    for (const k of stamp) syncStamps[k] = Date.now();
    chrome.storage.local.set({ syncStamps });
  });
  if (["week", "plan", "planDay", "planDone"].some((k) => k in ch)) gcalWeekSoon();
  // Turned-in work that came back from Drive (a reinstall, the other computer): mark it on the to-do list now.
  if (ch.gsSubmitted && gsync.isApplying()) chrome.storage.local.get(["snapshot", "gsSubmitted"]).then(async ({ snapshot, gsSubmitted = {} }) => {
    if (!snapshot) return;
    gs.applyTurnedIn(snapshot, gsSubmitted); gs.applyMarked(snapshot, (await settings()).doneItems);
    await chrome.storage.local.set({ snapshot }); await updateBadge(snapshot);
  }).catch(() => {});
  if (!["settings", "ledger", "gl", "examEdits", "lectureTopics", "studyLog", "checklists", "itemStats", "week", ...gsync.PLAN_KEYS, ...gsync.FOUND_KEYS, ...gsync.MORE_KEYS].some((k) => k in ch)) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => gsync.syncNow().catch(() => {}), 20e3);
});

// My week items for a date range: class times, study time and the plan's sittings (for Canvas's calendar page
// and Google Calendar).
async function weekItems(from, to) {
  const st = await chrome.storage.local.get(["week", "snapshot", "plan", "planDone", "planDay", "checklists", "itemStats"]);
  const s = await settings();
  const week = { ...emptyWeek(), ...(st.week || {}) };
  const courses = (st.snapshot?.courses || []).filter((c) => !(s.hiddenCourses || []).includes(c.id));
  const terms = Object.fromEntries(courses.map((c) => [c.id, { start: c.term_start ? ymd(new Date(c.term_start)) : null, end: c.term_end ? ymd(new Date(c.term_end)) : null }]));
  const color = (id) => { const own = s.look?.courseColors?.[id]; return (own && own !== "none" ? own : null) || st.snapshot?.colors?.[id] || "#8a8a8a"; };
  const name = (id) => { const c = courses.find((x) => String(x.id) === String(id)); return c ? c.code || c.name : ""; };
  const out = [];
  for (let m = mondayOf(new Date(`${from}T12:00:00`)); ymd(m) <= to; m = addDays(m, 7)) {
    for (const e of weekEvents(week, m, { courses, terms })) {
      if (e.date < from || e.date > to || e.type === "choose") continue;
      if (e.type === "study") out.push({ date: e.date, start: e.start, end: e.end, kind: "study", title: "Study time" });
      else out.push({ date: e.date, start: e.start, end: e.end, kind: e.meeting.kind === "office" ? "office" : "class", title: `${name(e.courseId)} ${e.meeting.label}`, sub: e.meeting.location || "", color: color(e.courseId) });
    }
  }
  if (st.plan) {
    const info = planInfo({ snapshot: st.snapshot, checklists: st.checklists, itemStats: st.itemStats, masteryLevel: s.masteryLevel || {} });
    const days = planDays(st.plan, week, { today: ymd(new Date()), done: st.planDone || {}, info, day: st.planDay, courses, terms });
    for (const c of [...days.today.map((x) => ({ ...x, date: ymd(new Date()) })), ...days.later])
      if (c.date >= from && c.date <= to) out.push({ date: c.date, start: c.start, end: c.end, kind: "plan", title: c.title, done: !!c.done, color: color(c.ref.split(":")[1]) });
  }
  // A planned sitting replaces the study time it uses (never drawn on top of it); what's left is free study time.
  const plans = out.filter((e) => e.kind === "plan");
  if (!plans.length) return out;
  const rest = out.filter((e) => e.kind !== "study");
  for (const e of out.filter((x) => x.kind === "study")) {
    const cuts = plans.filter((p) => p.date === e.date);
    for (const piece of freeStudy([e], cuts)) rest.push({ ...piece, title: "Free study time" });
  }
  return rest;
}

// New lectures join the "For your AI" list (courses where the student uses lecture mastery; same rules as the
// panel: only lectures posted after they started, never ones they removed). Runs with the regular refresh.
// ---------- updates ----------
// Chrome updates store extensions by itself every few hours. CampusPilot also asks for a check now and then, and
// applies a downloaded update right away unless something is in progress (a focus round, a request waiting for
// your AI, a zip being built); then it waits until that's done.
async function busyNow() {
  const { focus, aiPending } = await chrome.storage.local.get(["focus", "aiPending"]);
  const { progress: prog } = await chrome.storage.session.get("progress");
  return (focus && focus.phase && focus.phase !== "idle") || (aiPending && Date.now() - (aiPending.at || 0) < 2 * 3600e3) || !!prog;
}
async function applyUpdateWhenIdle() {
  const { updateReady } = await chrome.storage.local.get("updateReady");
  if (!updateReady) return;
  if (await busyNow()) { chrome.alarms.create("update-apply", { delayInMinutes: 5 }); return; }
  await chrome.storage.local.set({ updatedFrom: { version: chrome.runtime.getManifest().version, to: updateReady.version, at: Date.now() } });
  // Open panels and pages reload themselves into the new version (sidepanel/main.js), so nothing is left half-working.
  chrome.runtime.reload();
}
chrome.runtime.onUpdateAvailable.addListener(async (d) => {
  await chrome.storage.local.set({ updateReady: { version: d.version, at: Date.now() } });
  applyUpdateWhenIdle();
});
async function checkForUpdate() {
  try { const r = await chrome.runtime.requestUpdateCheck(); return r?.status ? r : { status: Array.isArray(r) ? r[0] : r }; }
  catch (e) { return { status: "error", error: e.message }; }
}
chrome.alarms.create("update-check", { periodInMinutes: 180 });
// Curating (lib/curator.js): keeps going in the background; this alarm picks it back up if Chrome stopped the worker.
chrome.alarms.create("curate", { periodInMinutes: 3 });
curator.initCurator({
  settings: () => settings(),
  lectures: (courseId) => actions.LECTURES({ courseId }),
  ensureDoc: async (courseId, l) => ensureLecture(await client(), courseId, l),
  saveFile: (file) => actions.FILE_SAVE({ file }),
  exams: () => actions.ALL_EXAMS({ past: true }),
  snippets: (courseId, lectures) => actions.LECTURE_SNIPPETS({ courseId, lectures }),
  materials: (req) => actions.ASSIGNMENT_MATERIALS(req),
  homework: (courseId, assignments) => actions.JUPYTER_HOMEWORK({ courseId, assignments }),
});
setTimeout(() => curator.refresh().catch(() => {}), 4000);
// A key set up (or back after being fixed): start right away.
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== "local") return;
  if (ch.aiKey && ch.aiKey.newValue?.key && ch.aiKey.newValue.key !== ch.aiKey.oldValue?.key) curator.unblock().then(() => curator.refresh({ force: true })).catch(() => {});
  // Terms accepted, practice turned back on: start without waiting for the next check
  const flipped = (k) => (ch.settings?.newValue?.[k] ?? null) !== (ch.settings?.oldValue?.[k] ?? null);
  if (ch.settings && (flipped("termsAccepted") || flipped("curatePaused") || flipped("aiProvider"))) { devlog("curator", "setup changed", { termsAccepted: !!ch.settings.newValue?.termsAccepted, paused: !!ch.settings.newValue?.curatePaused, provider: ch.settings.newValue?.aiProvider || null }); curator.refresh({ force: true }).catch(() => {}); }
  // the student moved something into or out of Lectures: the list follows their choice
  const moved = (k) => JSON.stringify(ch.settings?.newValue?.[k] || {}) !== JSON.stringify(ch.settings?.oldValue?.[k] || {});
  if (ch.settings && (moved("lectureKindOverride") || moved("lectureTierOverride") || moved("moduleKindOverride") || moved("hiddenCourses"))) curator.refresh({ force: true }).catch(() => {});
});
chrome.runtime.onStartup.addListener(async () => {
  setTimeout(() => checkForUpdate(), 60e3);
  const s = await settings();
  const conn = migrateConn(s, { gsPermission: await gs.hasGsPermission().catch(() => false) });
  if (conn) await actions.SAVE_SETTINGS({ conn });
});
chrome.runtime.onInstalled.addListener(async (d) => {
  if (d.reason !== "update") return;
  const now = chrome.runtime.getManifest().version;
  if (d.previousVersion && d.previousVersion !== now) await chrome.storage.local.set({ justUpdated: { from: d.previousVersion, to: now, at: Date.now() } });
  // 7.0: the chat-website way is gone; practice runs on the student's own key only. Leftovers of the old way go.
  {
    const { settings: st = {} } = await chrome.storage.local.get("settings");
    if (st.aiProvider && st.aiProvider !== "gemini-key") st.aiProvider = (await aiKey())?.key ? "gemini-key" : "";
    for (const k of ["aiName", "aiUrl", "aiClipboard", "aiAutofill", "localAi", "autoSets", "autoChecklist"]) delete st[k];
    await chrome.storage.local.set({ settings: st });
    await chrome.storage.local.remove(["aiQueue", "aiQueueRun", "aiQueueChecked", "autoPausedOn", "planChat"]); // aiQueueSkip stays: lectures the student took off the list aren't curated
    // early 7.0 builds could mark a whole kind of request "used up for today" after a per-minute limit: clear it
    await chrome.storage.local.remove(["curateWait", "curateBlocked"]);
  }
  await chrome.storage.local.remove("updateReady");
});

chrome.runtime.onSuspend?.addListener(() => devlog("background", "Chrome is stopping the background (idle or closing)"));
chrome.alarms.onAlarm.addListener(async (a) => {
  devlog("background", `alarm ${a.name}`);
  if (a.name === "gsync") { gsync.syncNow().catch(() => {}); return; }
  if (a.name === "gscheck") {
    // (Gradescope itself is only read when the student presses Sync Gradescope: reading it opens a tab)
    // Every few hours: keep copies of lecture files read before copies were kept (a few at a time).
    const { filesBackupAt = 0 } = await chrome.storage.local.get("filesBackupAt");
    if (Date.now() - filesBackupAt > 4 * 3600e3) { await chrome.storage.local.set({ filesBackupAt: Date.now() }); actions.FILES_BACKUP({ max: 25 }).catch(() => {}); }
    return;
  }
  if (a.name === "update-check") { checkForUpdate(); return; }
  if (a.name === "curate") { curator.refresh().catch(() => {}); return; }
  if (a.name === "update-apply") { applyUpdateWhenIdle(); return; }
  if (a.name === "focus-end") {
    const r = await focusTimer.finishPhase(null, restoreBadge);
    await focusNotify(r?.note);
    tickAlarm(r?.state?.phase === "break");
    return;
  }
  if (a.name === "focus-tick") {
    const f = await focusTimer.status();
    if (f.phase === "focus" || f.phase === "break") {
      await focusTimer.badge(f);
      // Missed alarm (computer was asleep): finish the phase now.
      if (f.pausedLeft == null && f.endsAt && Date.now() > f.endsAt + 30e3) { const r = await focusTimer.finishPhase(f, restoreBadge); await focusNotify(r?.note); tickAlarm(r?.state?.phase === "break"); }
    } else tickAlarm(false);
    return;
  }
  if (a.name !== "refresh") return;
  const s = await settings();
  if (!s.canvasUrl) return;
  await actions.SYNC().catch(() => {});
  await scanConnections().catch(() => {});
  // Exam dates: refresh any course not checked for 3 days (one per run, so it stays light)
  {
    const { exams = {}, snapshot } = await chrome.storage.local.get(["exams", "snapshot"]);
    const stale = (snapshot?.courses || []).find((c) => !(s.hiddenCourses || []).includes(c.id) && Date.now() - (exams[c.id]?.at || 0) > 3 * 864e5);
    if (stale) await actions.EXAMS({ courseId: stale.id, refresh: true }).catch(() => {});
  }
  curator.forgetLectures(); curator.refresh({ force: true }).catch(() => {});
  if (s.gcalWeekSync) { const { gcalWeekAt = 0 } = await chrome.storage.local.get("gcalWeekAt"); if (Date.now() - gcalWeekAt > 12 * 3600e3) gcalWeekSoon(); }
  if (s.libraryCourses.length) {
    const { libraryMeta = {} } = await chrome.storage.local.get("libraryMeta");
    const due = s.libraryCourses.filter((id) => Date.now() - (libraryMeta[id]?.at || 0) > 3 * 3600e3);
    if (due.length) actions.LIBRARY_SYNC({ courseIds: due }).catch(() => {});
  }
});
