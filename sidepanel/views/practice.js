// Study: Study now, the lectures you're working on, exam prep, and whatever else the student turns on.
import { h, state, views, send, act, plural, visibleSnapshot, courseName, courseColor, empty, seg, toggle, toast, rerender, openCourse, shortDate, lecturesFor } from "../core.js";
import { lectureMastery } from "../../lib/checklist.js";
import { icon } from "../../lib/icons.js";
import { bank, scopeStats, quizRow } from "../sheet.js";
import { startSession } from "../runner.js";
import { buildSession, isDue, isMistake, weakTopics, accuracy, allSessions, mastery, allQuizzes } from "../../lib/quiz.js";


// Study: Study now at the top, course chips, then the sections the student chose (Customize at the bottom).
// Default: In progress and Exam prep. Built off-screen and swapped in at the end, so overlapping redraws (practice
// curated in the background, a sync finishing) can never add their cards twice.
let studySeq = 0;
views.practice = async (root) => {
  const seq = ++studySeq;
  const draft = document.createElement("div");
  try { await buildStudy(draft); }
  finally { if (seq === studySeq) root.replaceChildren(...draft.childNodes); }
};
const SECTIONS = { progress: "In progress", exams: "Exam prep", notStarted: "Not started yet", flashcards: "Flashcards", quizzes: "Your quizzes", weak: "Weak spots" };
const DEFAULT_ON = ["progress", "exams"];
const studyPrefs = () => {
  const p = state.settings.studyPrefs || {};
  const order = [...new Set([...(p.order || []), ...Object.keys(SECTIONS)])].filter((k) => SECTIONS[k]);
  return { course: p.course ?? "all", on: new Set(p.on || DEFAULT_ON), order, pinned: new Set(p.pinned || []), hidden: new Set(p.hidden || []), hiddenGroups: new Set(p.hiddenGroups || []), open: p.open || {} };
};
const savePrefs = async (patch) => { const { saveSettings } = await import("../core.js"); await saveSettings({ studyPrefs: { ...(state.settings.studyPrefs || {}), ...patch } }); };

async function buildStudy(root) {
  const snap = visibleSnapshot();
  const P = studyPrefs();
  const courses = snap?.courses || [];
  const inCourse = (id) => P.course === "all" || String(P.course) === String(id);
  const visible = new Set(courses.map((c) => c.id));
  const all = (await bank()).filter((q) => (!snap || visible.has(q.courseId)) && inCourse(q.courseId));
  root.append(h("div", { class: "page-head" }, h("h2", { class: "page-title" }, "Study")));

  // Study now (the same as on Home)
  const due = all.filter((q) => q.seen && isDue(q));
  root.append(h("button", { class: "study-now-btn", onclick: () => studyNow() },
    h("span", { class: "ico-wrap", "aria-hidden": "true" }, icon("play", 20)),
    h("span", { class: "grow" }, h("b", {}, "Study now"), h("small", {}, due.length ? `About 10 minutes · ${plural(Math.min(15, due.length), "review")} first` : "About 10 minutes · your next round"))));

  // course chips
  if (courses.length > 1) root.append(h("div", { class: "chips-row", role: "radiogroup", "aria-label": "Course" },
    [["all", "All"], ...courses.map((c) => [String(c.id), c.code || c.name])].map(([id, label]) => h("button", { class: "chip" + (String(P.course) === id ? " on" : ""), role: "radio", "aria-checked": String(String(P.course) === id),
      onclick: async () => { await savePrefs({ course: id }); rerender(); } }, label))));

  const sets = (await startedLectures(snap, { limit: 400 })).filter((x) => inCourse(x.r.courseId));
  const ctx = { snap, P, all, sets, inCourse };
  for (const k of P.order) {
    if (!P.on.has(k)) continue;
    const el = await SECTION_BUILD[k](ctx).catch(() => null);
    if (el) root.append(el);
  }
  // hidden lectures and groups: one line at the bottom, nothing lost
  const nHidden = P.hidden.size + P.hiddenGroups.size;
  if (nHidden) root.append(h("details", { class: "card hidden-card" }, h("summary", {}, `Hidden (${nHidden})`),
    [...P.hidden].map((key) => h("div", { class: "row hidden-row" }, h("span", { class: "grow" }, titleOf(sets, key)), h("button", { class: "linkish", onclick: async () => { P.hidden.delete(key); await savePrefs({ hidden: [...P.hidden] }); rerender(); } }, "Show"))),
    [...P.hiddenGroups].map((g) => h("div", { class: "row hidden-row" }, h("span", { class: "grow" }, g.split("|").slice(1).join("|")), h("button", { class: "linkish", onclick: async () => { P.hiddenGroups.delete(g); await savePrefs({ hiddenGroups: [...P.hiddenGroups] }); rerender(); } }, "Show")))));
  root.append(customizeCard(P));
}
const titleOf = (sets, key) => sets.find((x) => x.key === key)?.r.lecture?.title || "A lecture";

async function openSet(courseId, key, lecture) {
  const list = await lecturesFor(courseId).catch(() => []);
  const l = list.find((y) => y.key === key) || { ...lecture, key };
  const { openSheet, lectureScope } = await import("../sheet.js");
  openSheet(lectureScope(courseId, l));
}
// ⋯ on a lecture: Pin to top, Hide, Start over.
function lectureMenu(x, P) {
  const menu = h("details", { class: "menu row-menu" },
    h("summary", { class: "ghost small", title: "More", "aria-label": `More for ${x.r.lecture?.title || "this lecture"}` }, icon("more", 16)),
    h("div", { class: "menu-list", role: "menu" },
      h("button", { role: "menuitem", onclick: async () => { P.pinned.has(x.key) ? P.pinned.delete(x.key) : P.pinned.add(x.key); await savePrefs({ pinned: [...P.pinned] }); rerender(); } }, P.pinned.has(x.key) ? "Unpin" : "Pin to top"),
      h("button", { role: "menuitem", onclick: async () => { P.hidden.add(x.key); P.pinned.delete(x.key); await savePrefs({ hidden: [...P.hidden], pinned: [...P.pinned] }); rerender(); } }, "Hide"),
      h("button", { role: "menuitem", onclick: async () => {
        if (!confirm(`Start “${x.r.lecture?.title || "this lecture"}” over? Your progress on it is cleared; its questions stay.`)) return;
        const { itemStats = {} } = await chrome.storage.local.get("itemStats");
        delete itemStats[x.key];
        await chrome.storage.local.set({ itemStats });
        toast("Started over.", { ms: 4000 }); rerender();
      } }, "Start over")));
  return menu;
}
const lectureRowEl = (x, P) => h("div", { class: "progress-row-wrap" },
  h("button", { class: "progress-row", onclick: () => openSet(x.r.courseId, x.key, x.r.lecture) },
    h("span", { class: "dot", style: `background:${courseColor(x.r.courseId)}` }),
    h("span", { class: "grow" }, h("b", {}, P.pinned.has(x.key) ? [icon("pin", 12), " ", x.r.lecture?.title || "Lecture"] : x.r.lecture?.title || "Lecture"), h("small", {}, `${courseName(x.r.courseId)} · ${progressWords(x.m)}`)),
    h("span", { class: "meter wide", title: "Locked in" }, h("i", { style: `width:${Math.round((x.m.mastered / x.m.total) * 100)}%` }))),
  lectureMenu(x, P));

// Groups the way the course is organised: its modules when they're clearly units (a few lectures each), otherwise the
// week each lecture was posted. Never asks; always short.
function groupLectures(rows) {
  const byCourse = new Map();
  for (const x of rows) { const id = x.r.courseId; if (!byCourse.has(id)) byCourse.set(id, []); byCourse.get(id).push(x); }
  const groups = [];
  for (const [courseId, list] of byCourse) {
    const mods = new Map();
    for (const x of list) { const m = x.l?.module || x.r.lecture?.module || ""; if (!mods.has(m)) mods.set(m, []); mods.get(m).push(x); }
    const clean = mods.size >= 2 && [...mods.keys()].every((m) => m && m !== "Files") && [...mods.values()].filter((v) => v.length >= 2).length >= Math.ceil(mods.size / 2) && mods.size < list.length;
    if (clean) for (const [m, xs] of mods) groups.push({ id: `${courseId}|${m}`, courseId, title: m, rows: xs });
    else {
      const wk = new Map();
      for (const x of list) {
        const t = Date.parse(x.l?.date || x.r.lecture?.date || "") || x.r.at || 0;
        const mon = new Date(t); mon.setHours(0, 0, 0, 0); mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7));
        const k = t ? mon.getTime() : 0;
        if (!wk.has(k)) wk.set(k, []); wk.get(k).push(x);
      }
      for (const [k, xs] of [...wk].sort((a, b) => b[0] - a[0])) groups.push({ id: `${courseId}|${k ? `Week of ${new Date(k).toLocaleDateString([], { month: "short", day: "numeric" })}` : "Earlier"}`, courseId, title: k ? `Week of ${new Date(k).toLocaleDateString([], { month: "short", day: "numeric" })}` : "Earlier", rows: xs });
    }
  }
  return groups;
}
function groupsEl(rows, P, { foldAll = false } = {}) {
  const groups = groupLectures(rows).filter((g) => !P.hiddenGroups.has(g.id));
  const lastOf = (g) => Math.max(...g.rows.map((x) => x.last || 0));
  const openId = foldAll ? null : [...groups].sort((a, b) => lastOf(b) - lastOf(a))[0]?.id;
  return groups.map((g) => {
    const locked = g.rows.reduce((a, x) => a + (x.m?.mastered || 0), 0), total = g.rows.reduce((a, x) => a + (x.m?.total || 0), 0);
    const isOpen = P.open[g.id] ?? g.id === openId;
    const d = h("details", { class: "lec-group", open: isOpen },
      h("summary", {}, h("span", { class: "dot", style: `background:${courseColor(g.courseId)}` }),
        h("span", { class: "grow" }, h("b", {}, g.title), h("small", {}, ` · ${plural(g.rows.length, "lecture")}${total ? ` · ${locked} locked in` : ""}`)),
        total ? h("span", { class: "meter", "aria-hidden": "true" }, h("i", { style: `width:${Math.round((locked / total) * 100)}%` })) : null,
        h("button", { class: "btn tiny soft", onclick: (e) => { e.preventDefault(); practiceGroup(g); } }, "Practice"),
        h("button", { class: "ghost small", title: "Hide this group", "aria-label": `Hide ${g.title}`, onclick: async (e) => { e.preventDefault(); P.hiddenGroups.add(g.id); await savePrefs({ hiddenGroups: [...P.hiddenGroups] }); rerender(); } }, icon("close", 12))),
      g.rows.map((x) => x.m ? lectureRowEl(x, P) : notStartedRow(x)));
    d.addEventListener("toggle", () => { P.open[g.id] = d.open; savePrefs({ open: P.open }); });
    return d;
  });
}
// Practice exactly that group: its lectures' questions, mixed (curated ones only).
async function practiceGroup(g) {
  const keys = new Set(g.rows.map((x) => x.key));
  const qs = (await bank()).filter((q) => keys.has(q.lectureKey) && q.type !== "card");
  if (!qs.length) return toast("This group's practice is still being curated.", { ms: 5000 });
  await startSession(buildSession(qs, { mode: "practice", count: 12 }), { mode: "practice", title: g.title });
}
const notStartedRow = (x) => h("button", { class: "progress-row", onclick: () => openSet(x.r.courseId, x.key, x.l) },
  h("span", { class: "dot", style: `background:${courseColor(x.r.courseId)}` }),
  h("span", { class: "grow" }, h("b", {}, x.l.title), h("small", {}, `${courseName(x.r.courseId)}${x.ready ? " · ready" : ""}`)), icon("chevron", 16));

const SECTION_BUILD = {
  // In progress: only lectures you've started; pinned first, then the 5 most recent; "Show all" groups the rest.
  async progress({ sets, P }) {
    const started = sets.filter((x) => !P.hidden.has(x.key) && (x.m.learning + x.m.review + x.m.mastered) > 0);
    if (!started.length) return h("div", { class: "card" }, h("h3", {}, "In progress"),
      h("p", { class: "muted", style: "margin:4px 0 0" }, "Lectures you start show up here. Press Study now, or open a lecture from Courses."));
    const pinned = started.filter((x) => P.pinned.has(x.key)), rest = started.filter((x) => !P.pinned.has(x.key));
    const first = [...pinned, ...rest.slice(0, 5)];
    const more = rest.slice(5);
    const card = h("div", { class: "card" }, h("h3", {}, "In progress"), first.map((x) => lectureRowEl(x, P)));
    if (more.length) {
      const box = h("div", { class: "lec-groups" });
      const btn = h("button", { class: "linkish show-all", onclick: () => { btn.remove(); box.append(...groupsEl(started.filter((x) => !P.pinned.has(x.key)), P)); } }, `Show all (${started.length})`);
      card.append(btn, box);
    }
    return card;
  },
  // Exam prep: one card per exam (lectures are chosen inside the practice exam).
  async exams({ inCourse }) {
    const allExams = (await send("ALL_EXAMS", { past: true }).catch(() => [])).filter((e) => inCourse(e.courseId));
    const card = await (await import("../practiceexam.js")).examsCard(allExams, { days: 21 }).catch(() => null);
    if (card) card.querySelector("h3").textContent = "Exam prep";
    return card;
  },
  // Not started yet: every core lecture you haven't started, grouped and folded.
  async notStarted({ snap, sets, P, inCourse }) {
    const { checklists = {} } = await chrome.storage.local.get("checklists");
    const { lectureKind, lectureTier, STUDY_TYPES } = await import("../../lib/lecturekind.js");
    const startedKeys = new Set(sets.filter((x) => (x.m.learning + x.m.review + x.m.mastered) > 0).map((x) => x.key));
    const rows = [];
    for (const c of (snap?.courses || []).filter((x) => inCourse(x.id))) {
      for (const l of await lecturesFor(c.id).catch(() => [])) {
        if (!STUDY_TYPES.includes(l.type) || startedKeys.has(l.key) || P.hidden.has(l.key)) continue;
        if (lectureKind(l, state.settings.lectureKindOverride || {}, state.settings.moduleKindOverride || {}, state.aiKinds || {}) !== "lecture") continue;
        if (lectureTier(l, state.settings.lectureTierOverride || {}, state.aiKinds || {}) !== "priority") continue;
        rows.push({ key: l.key, l, r: { courseId: c.id, lecture: l }, ready: checklists[l.key]?.ready !== false && !!checklists[l.key], last: Date.parse(l.date || "") || 0 });
      }
    }
    if (!rows.length) return null;
    return h("div", { class: "card" }, h("h3", {}, "Not started yet"), h("div", { class: "lec-groups" }, groupsEl(rows, P, { foldAll: true })));
  },
  async flashcards({ sets }) {
    const withTerms = sets.filter((x) => (x.r.cl?.terms || []).length);
    if (!withTerms.length) return null;
    return h("div", { class: "card" }, h("h3", {}, "Flashcards"),
      withTerms.slice(0, 6).map((x) => h("button", { class: "progress-row", onclick: async () => { const { openFlashcards, lectureScope } = await import("../sheet.js"); const l = (await lecturesFor(x.r.courseId).catch(() => [])).find((y) => y.key === x.key) || { ...x.r.lecture, key: x.key }; openFlashcards(lectureScope(x.r.courseId, l)); } },
        h("span", { class: "dot", style: `background:${courseColor(x.r.courseId)}` }), h("span", { class: "grow" }, h("b", {}, x.r.lecture?.title || "Lecture"), h("small", {}, plural(x.r.cl.terms.length, "card"))), icon("chevron", 16))));
  },
  async quizzes({ snap, inCourse }) {
    const visible = new Set((snap?.courses || []).map((c) => c.id));
    const quizzes = (await allQuizzes().catch(() => [])).filter((z) => (!snap || visible.has(z.courseId)) && inCourse(z.courseId)).sort((a, b) => b.createdAt - a.createdAt);
    if (!quizzes.length) return null;
    state.quizShow ??= 4;
    return h("div", { class: "card" }, h("h3", {}, "Your quizzes"),
      h("div", { class: "quiz-list" }, quizzes.slice(0, state.quizShow).map((z) => quizRow(z, { showScope: true }))),
      quizzes.length > state.quizShow ? h("button", { class: "btn small soft block", style: "margin-top:6px", onclick: () => { state.quizShow += 10; rerender(); } }, `Show more (${quizzes.length - state.quizShow})`) : null);
  },
  async weak({ all }) {
    const mistakes = all.filter(isMistake);
    if (!mistakes.length) return null;
    const topics = weakTopics(all).slice(0, 5);
    return h("div", { class: "card" }, h("h3", {}, "Weak spots"),
      topics.length ? topics.map((t) => h("div", { class: "item" }, h("div", { class: "main" }, h("b", {}, t.topic), h("div", { class: "meta" }, `${Math.round((t.accuracy || 0) * 100)}% right`)))) : null,
      h("button", { class: "btn small block", style: "margin-top:6px", onclick: () => startSession(buildSession(all, { mode: "mistakes", count: 20 }), { mode: "practice", title: "My mistakes" }) }, `Practice the ${plural(mistakes.length, "question")} you missed`));
  },
};

// Customize: turn sections on or off, and change their order.
function customizeCard(P) {
  return h("details", { class: "card customize" }, h("summary", {}, "Customize"),
    h("p", { class: "hint", style: "margin-top:0" }, "Choose what shows on Study, and in what order."),
    P.order.map((k, i) => h("div", { class: "row cust-row" },
      h("label", { class: "grow" }, h("input", { type: "checkbox", checked: P.on.has(k), onchange: async (e) => { e.target.checked ? P.on.add(k) : P.on.delete(k); await savePrefs({ on: [...P.on] }); rerender(); } }), " ", SECTIONS[k]),
      h("button", { class: "ghost small", disabled: i === 0, "aria-label": `Move ${SECTIONS[k]} up`, onclick: async () => { const o = [...P.order]; [o[i - 1], o[i]] = [o[i], o[i - 1]]; await savePrefs({ order: o }); rerender(); } }, "↑"),
      h("button", { class: "ghost small", disabled: i === P.order.length - 1, "aria-label": `Move ${SECTIONS[k]} down`, onclick: async () => { const o = [...P.order]; [o[i + 1], o[i]] = [o[i], o[i + 1]]; await savePrefs({ order: o }); rerender(); } }, "↓"))));
}

// Every lecture that's been set up, most recently studied first.
// "Study now": about 10 minutes, picked for you. Due reviews first, then the next round of the lecture you're learning.
export async function studyNow() {
  const snap = visibleSnapshot();
  const visible = new Set((snap?.courses || []).map((c) => c.id));
  const all = (await bank()).filter((q) => !snap || visible.has(q.courseId));
  const due = all.filter((q) => q.seen && isDue(q));
  const going = (await startedLectures(snap)).filter((x) => x.m.mastered < x.m.total);
  const learn = async () => {
    const x = going[0];
    if (!x) return toast("You're caught up: nothing due and nothing half-finished. Pick a new lecture in Study.", { ms: 6000 });
    const list = await lecturesFor(x.r.courseId).catch(() => []);
    const l = list.find((y) => y.key === x.key) || { ...x.r.lecture, key: x.key };
    const { lectureScope, openSheet } = await import("../sheet.js");
    const scope = lectureScope(x.r.courseId, l);
    const { itemLevel } = await import("../../lib/checklist.js");
    const { ruleFor, startPart } = await import("../mastery.js");
    const { itemStats = {} } = await chrome.storage.local.get("itemStats");
    const st = itemStats[x.key] || {}, rule = ruleFor(x.r.courseId);
    const made = new Set(all.filter((q) => q.v === 2 && q.lectureKey === x.key).map((q) => q.part));
    const part = x.r.parts?.find((p) => made.has(p.n) && p.items.some((id) => itemLevel(st[id], rule) !== "mastered"));
    return part ? startPart(scope, part.n) : openSheet(scope);
  };
  if (!due.length) return learn();
  const count = Math.min(15, due.length);
  await startSession(buildSession(due, { mode: "review", count }), { mode: "review", title: "Study now · review",
    onDone: () => { if (going.length) toast(`Review done. Next: ${going[0].r.lecture?.title || "your lecture"}.`, { ms: 9000, action: { label: "Keep going", run: learn } }); } });
}

async function startedLectures(snap, { limit = 12 } = {}) {
  const { checklists = {}, itemStats = {} } = await chrome.storage.local.get(["checklists", "itemStats"]);
  const courses = new Set((snap?.courses || []).map((c) => String(c.id)));
  const rule = (id) => (state.settings.masteryLevel || {})[id] || "solid";
  const rows = Object.entries(checklists).filter(([, r]) => courses.has(String(r.courseId)) && r.cl && r.ready !== false).map(([key, r]) => {
    const m = lectureMastery(r.cl, itemStats[key] || {}, rule(r.courseId));
    const practiced = Object.values(itemStats[key] || {}).flat().map((x) => x.at || 0);
    const last = practiced.length ? Math.max(...practiced) : 0;
    return { key, r, m, last };
  }).filter((x) => x.m.total);
  // the lecture as listed now (its module and date, for grouping)
  for (const x of rows) x.l = (state.lectureCache[x.r.courseId] || []).find((y) => y.key === x.key) || null;
  return rows.sort((a, b) => b.last - a.last || (b.r.at || 0) - (a.r.at || 0)).slice(0, limit);
}
// The next lecture to start: the newest one not set up yet, in the course studied most recently (or the first course).
async function nextLecture(sets, snap) {
  const courseId = sets[0]?.r.courseId ?? snap?.courses?.[0]?.id;
  if (courseId == null) return null;
  const { checklists = {} } = await chrome.storage.local.get("checklists");
  const { lectureKind, lectureTier } = await import("../../lib/lecturekind.js");
  const lecs = (await lecturesFor(courseId).catch(() => [])).filter((l) => lectureKind(l, state.settings.lectureKindOverride || {}, state.settings.moduleKindOverride || {}, state.aiKinds || {}) === "lecture" && !checklists[l.key]);
  const core = lecs.filter((l) => lectureTier(l, state.settings.lectureTierOverride || {}, state.aiKinds || {}) === "priority");
  const l = core.find((x) => x.is_new) || core[0] || lecs.find((x) => x.is_new) || lecs[0];
  return l ? { courseId, l } : null;
}

// What's been done, in words: locked in once anything is, practiced until then (never "0 of 9 locked in" after a round).
function progressWords(m) {
  const practiced = (m.learning || 0) + (m.review || 0);
  if (m.total && m.mastered === m.total) return "All locked in";
  if (m.mastered) return `${m.mastered} of ${m.total} locked in${practiced ? ` · ${practiced} practiced` : ""}`;
  if (practiced) return `${practiced} of ${m.total} practiced`;
  return `${m.total} ideas to learn`;
}
