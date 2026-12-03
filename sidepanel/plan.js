// Study plan: made by CampusPilot from what's actually due (nothing to pick, nothing can be left out). Each
// assignment's time is estimated once from its real files (in the background, lib/curator.js › doSize); lectures from
// your own pace; exam review from what the exam covers. CampusPilot fits it all into the study times you set, and when
// it doesn't all fit, everything gets a fair, shorter share. Tap a time to change it. It re-fits itself when something
// changes: a new assignment, a moved due date, new study times.
import { h, state, send, toast, plural, visibleSnapshot, lecturesFor, courseColor, courseName, rerender } from "./core.js";
import { icon } from "../lib/icons.js";
import { ymd, addDays, emptyWeek, niceTime, toMin } from "../lib/schedule.js";
import { studySlots, planDays, planInfo, learnFirst, fitFair } from "../lib/planner.js";
import { allItems, itemLevel } from "../lib/checklist.js";
import { examLectures } from "../lib/examplan.js";
import { allSessions } from "../lib/quiz.js";

const DAYMS = 864e5;
const get = async (keys) => chrome.storage.local.get(keys);
const aRef = (courseId, id) => `a:${courseId}:${id}`;
const courseCtx = () => {
  const courses = visibleSnapshot()?.courses || [];
  return { courses, terms: Object.fromEntries(courses.map((c) => [c.id, { start: c.term_start ? ymd(new Date(c.term_start)) : null, end: c.term_end ? ymd(new Date(c.term_end)) : null }])) };
};
const DEFAULT_MIN = { quiz: 30, assignment: 120 };
const fmtMin = (m) => (m >= 60 ? `${Math.round(m / 6) / 10} h` : `${Math.round(m)} min`).replace(".0 h", " h");

async function paceSeconds() {
  const all = await allSessions().catch(() => []);
  const times = all.slice(-40).flatMap((s) => (s.perQuestion || []).map((x) => x.ms)).filter((ms) => ms > 3e3 && ms < 6e5);
  return times.length >= 8 ? times.reduce((a, b) => a + b, 0) / times.length / 1000 : 60;
}

/**
 * The plan, built from what's due right now: { plan, short (minutes missing), waiting (assignments still being
 * estimated) }. Saved (so the Study schedule, Canvas's calendar and Google Calendar show the same thing) when it changed.
 */
export async function buildPlan({ force = false } = {}) {
  const st = await get(["plan", "planSizes", "planEdits", "checklists", "itemStats", "week"]);
  const week = { ...emptyWeek(), ...(st.week || {}) };
  const sizes = st.planSizes || {}, edits = st.planEdits || {}, checklists = st.checklists || {}, itemStats = st.itemStats || {};
  const snap = visibleSnapshot();
  const today = ymd(new Date());
  const exams = await send("ALL_EXAMS").catch(() => []);
  // until two weeks from now, or the next exam if that's later (four weeks at most)
  const nextExam = exams.map((e) => String(e.date).slice(0, 10)).filter((d) => d >= today).sort()[0];
  const to = ymd(new Date(Math.min(Date.now() + 27 * DAYMS, Math.max(Date.now() + 13 * DAYMS, nextExam ? Date.parse(`${nextExam}T12:00:00`) : 0))));
  const pace = await paceSeconds();
  const tasks = [], dues = {}, needs = {}, extra = [], refs = [];
  let order = 0;
  for (const c of snap?.courses || []) {
    const rule = (state.settings.masteryLevel || {})[c.id] || "solid";
    const lectures = await lecturesFor(c.id).catch(() => []);
    const leftOf = (key) => { const rec = checklists[key]; return rec ? allItems(rec.cl).filter((it) => !["learning", "mastered"].includes(itemLevel(itemStats[key]?.[it.id], rule))).length : null; };
    // every assignment due in the window that isn't turned in
    for (const a of c.assignments || []) {
      if (!a.due_at || a.submitted || a.graded || a.excused || a.blocked) continue;
      const t = Date.parse(a.due_at);
      if (t < Date.now() - DAYMS || ymd(new Date(t)) > to) continue;
      const ref = aRef(c.id, a.id);
      refs.push(ref); dues[ref] = a.due_at;
      const size = sizes[ref]?.due === a.due_at ? sizes[ref] : null;
      const base = edits[ref] ?? (size ? Math.round(size.hours * 60) : a.kind === "quiz" || a.is_quiz ? DEFAULT_MIN.quiz : DEFAULT_MIN.assignment);
      tasks.push({ id: `a${order}`, ref, title: a.name, minutes: base, full: base, earliest: null, latest: null, priority: 1, order: order++, estimating: !size && edits[ref] == null });
      // learn first: the lectures it needs, when they're not learned yet
      for (const key of size?.needKeys || []) {
        const l = lectures.find((x) => x.key === key);
        if (!l) continue;
        const left = leftOf(key);
        if (left === 0) continue;
        const lref = `lec:${key}`;
        (needs[ref] ||= []).push(lref);
        const mins = edits[lref] ?? (left ? Math.round((left * pace * 1.6) / 60) + 5 : 45);
        if (!extra.some((x) => x.ref === lref)) extra.push({ ref: lref, title: `Learn ${l.title}`, minutes: mins, for: a.name });
      }
    }
    // exam review: what the exam covers that isn't locked in yet, done by the day before (none on the exam day itself)
    for (const e of exams.filter((x) => x.courseId === c.id && String(x.date).slice(0, 10) > today && String(x.date).slice(0, 10) <= to)) {
      const covered = examLectures(e, exams.filter((x) => x.courseId === c.id), lectures);
      const open = covered.filter((l) => leftOf(l.key) !== 0).length;
      const ref = `review:${c.id}`;
      const mins = edits[`${ref}:${e.title}`] ?? Math.min(180, Math.max(45, open * 15));
      const day = String(e.date).slice(0, 10);
      tasks.push({ id: `r${order}`, ref, editKey: `${ref}:${e.title}`, title: `${e.title}: practice exam`, minutes: mins, full: mins, earliest: null, latest: ymd(addDays(new Date(`${day}T12:00:00`), -1)), priority: 1, order: order++ });
    }
  }
  const slots = studySlots(week, today, to, courseCtx());
  let all = learnFirst(tasks, { needs, dues, extra, today, slots });
  for (const t of all) { t.full ??= t.minutes; t.remaining = t.minutes; }
  // doesn't all fit: everything gets a fair, shorter share (never dropped)
  const fair = fitFair(all, slots, { today });
  all = fair.tasks.map((t) => ({ ...t, minutes: t.remaining }));
  const sig = JSON.stringify([to, all.map((t) => [t.ref, t.minutes, t.latest, t.earliest, t.hardLatest || null]), week.at || 0]);
  const prev = st.plan;
  const plan = { tasks: all, at: prev?.sig === sig && !force ? prev.at : Date.now(), from: today, to, sig, left0: prev?.sig === sig ? prev.left0 || {} : {}, auto: true };
  if (!prev || prev.sig !== sig || force) await chrome.storage.local.set({ plan, ...(prev?.sig !== sig || force ? { planDay: null } : {}) });
  // anything not estimated yet (or whose due date moved) is estimated in the background
  const waiting = all.filter((t) => t.estimating).map((t) => t.ref);
  if (waiting.length) send("PLAN_SIZES", { refs: waiting }).catch(() => {});
  return { plan, short: fair.short, waiting, hasTime: slots.length > 0, week };
}

async function computeDays(built) {
  const st = await get(["planDone", "planDay", "checklists", "itemStats", "snapshot"]);
  const info = planInfo({ snapshot: st.snapshot, checklists: st.checklists, itemStats: st.itemStats, masteryLevel: state.settings.masteryLevel || {} });
  const today = ymd(new Date());
  const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
  const days = planDays(built.plan, built.week, { today, done: st.planDone || {}, info, day: st.planDay, nowMin, ...courseCtx() });
  if (!st.planDay || st.planDay.date !== today || st.planDay.at < built.plan.at || st.planDay.at < (built.week.at || 0))
    await chrome.storage.local.set({ planDay: { date: today, at: Date.now(), chunks: days.today } });
  return days;
}

export async function startTask(ref) {
  const [kind, a, b] = ref.split(":");
  if (kind === "a") {
    const c = state.snapshot?.courses.find((x) => String(x.id) === a);
    const as = c?.assignments.find((x) => String(x.id) === b);
    if (as?.url) return chrome.tabs.create({ url: as.url });
    return toast("This assignment isn't open anymore.");
  }
  if (kind === "lec") {
    const key = ref.slice(4), courseId = Number(key.split(":")[0]);
    const l = (await lecturesFor(courseId).catch(() => [])).find((x) => x.key === key);
    const { openSheet, lectureScope } = await import("./sheet.js");
    if (l) return openSheet(lectureScope(courseId, l));
    return toast("CampusPilot can't find this lecture right now.");
  }
  if (kind === "review") return (await import("./practiceexam.js")).openPracticeExam(Number(a));
}

async function toggleDone(chunk) {
  const { planDay, planDone = {} } = await get(["planDay", "planDone"]);
  if (!planDay) return;
  const c = planDay.chunks.find((x) => x.id === chunk.id);
  if (!c) return;
  c.done = !c.done;
  planDone[c.ref] = Math.max(0, (planDone[c.ref] || 0) + (c.done ? c.minutes : -c.minutes));
  await chrome.storage.local.set({ planDay, planDone });
  rerender();
}

// Tap a time to change it: the whole task's time, remembered; the plan re-fits right away.
function timeChip(task, minutes) {
  const btn = h("button", { class: "time-chip", title: "Change how long this takes", "aria-label": `${task.title}: ${fmtMin(minutes)}. Change how long it takes` }, task?.estimating ? "…" : fmtMin(minutes));
  btn.onclick = (e) => {
    e.stopPropagation();
    const input = h("input", { type: "number", min: 10, max: 2400, step: 5, value: Math.round(task.full || task.minutes), "aria-label": "Minutes", class: "time-edit" });
    const save = async () => {
      const v = Math.round(Number(input.value));
      if (!(v >= 10 && v <= 2400)) return rerender();
      const { planEdits = {} } = await get("planEdits");
      planEdits[task.editKey || task.ref] = v;
      await chrome.storage.local.set({ planEdits });
      rerender();
    };
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") save(); if (ev.key === "Escape") rerender(); });
    input.addEventListener("blur", save);
    btn.replaceWith(h("span", { class: "time-edit-wrap" }, input, h("small", {}, "min")));
    setTimeout(() => { input.focus(); input.select(); }, 0);
  };
  return btn;
}

/** Inside Study now on Home: today's classes and sittings, or the one step that gets a plan going. */
export async function planBlock({ schedule = { has: false, rows: [] } } = {}) {
  const openWeek = () => import("./weekai.js").then((m) => m.openWeek());
  const built = await buildPlan();
  if (!built.hasTime) return h("button", { class: "plan-setup", onclick: openWeek },
    icon("calendar", 18), h("span", { class: "grow" }, h("b", {}, "Set your study times"), h("small", {}, "and get a daily plan")), icon("chevron", 16));
  const days = await computeDays(built);
  const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
  const byId = new Map(built.plan.tasks.map((t) => [t.id, t]));
  const courseOf = (ref) => Number(ref.split(":")[1]);
  const chipShown = new Set(); // a task's time chip on its first sitting of the day only
  const row = (c) => {
    const past = toMin(c.end) <= nowMin && !c.done, now = toMin(c.start) <= nowMin && nowMin < toMin(c.end);
    const task = byId.get(c.taskId) || { ref: c.ref, title: c.title, minutes: c.minutes };
    return h("div", { class: `plan-row${c.done ? " done" : ""}${now ? " now" : ""}${past ? " missed" : ""}`, style: `--c:${courseColor(courseOf(c.ref))}` },
      h("input", { type: "checkbox", checked: !!c.done, "aria-label": `Done: ${c.title}`, title: "Done", onchange: () => toggleDone(c) }),
      h("span", { class: "sched-time", title: `${niceTime(c.start)}–${niceTime(c.end)}` }, niceTime(c.start)),
      h("span", { class: "sched-bar" }),
      h("span", { class: "grow" }, h("b", {}, c.title), h("small", {}, ` · ${courseName(courseOf(c.ref))}`)),
      chipShown.has(c.taskId) ? null : (chipShown.add(c.taskId), timeChip(task, task.full ?? task.minutes)),
      c.done ? null : h("button", { class: "btn tiny soft", onclick: () => startTask(c.ref).catch((e) => toast(e.message, { error: true })) }, "Start"));
  };
  const merged = [...days.today.map((c) => ({ start: c.start, node: row(c) })), ...schedule.rows.filter((x) => x.type !== "study")]
    .sort((a, b) => toMin(a.start) - toMin(b.start)).map((x) => x.node);
  const nextSlot = days.later[0];
  const tight = built.short >= 30;
  return h("div", { class: "plan-block" },
    merged.length ? h("div", { class: "sched" }, merged)
      : h("div", { class: "muted plan-next" }, nextSlot ? `Next study time: ${new Date(`${nextSlot.date}T12:00:00`).toLocaleDateString([], { weekday: "long" })} ${niceTime(nextSlot.start)}` : "Nothing planned today."),
    tight ? h("div", { class: "note plan-tight" }, `You'd need about ${fmtMin(built.short)} more to cover everything properly.`,
      h("div", { class: "actions" },
        h("button", { class: "btn small", onclick: openWeek }, "Add study time"),
        h("button", { class: "btn small soft", onclick: () => redoPlan() }, "Redo plan"))) : null,
    h("div", { class: "plan-foot" },
      days.later.length ? h("details", { class: "topic-more" }, h("summary", {}, `Coming up: ${plural(days.later.length, "sitting")}`),
        days.later.slice(0, 12).map((c) => h("div", { class: "plan-later" }, h("span", { class: "sched-time" }, `${new Date(`${c.date}T12:00:00`).toLocaleDateString([], { weekday: "short" })} ${niceTime(c.start)}`), h("span", { class: "grow" }, c.title)))) : h("span", { class: "grow" }),
      tight ? null : h("button", { class: "linkish", onclick: () => redoPlan() }, "Redo plan"),
      h("button", { class: "linkish", onclick: openWeek }, "Study times")));
}

/** Redo plan: fresh estimates for anything not estimated or changed, and a fresh fit. */
export async function redoPlan() {
  await chrome.storage.local.set({ planDay: null });
  const built = await buildPlan({ force: true });
  toast(built.waiting.length ? `Plan redone. ${plural(built.waiting.length, "assignment")} still being estimated; the plan updates by itself.` : "Plan redone.", { ms: 5000 });
  rerender();
}

/** On panel start: keep the plan in step (it re-fits itself). */
export async function checkPlan() { await buildPlan().catch(() => {}); }
export const openPlanSheet = () => redoPlan();
// Older replies (no longer requested from the panel): kept so nothing breaks.
export async function importSizes() {}
export async function importPriorities() {}
