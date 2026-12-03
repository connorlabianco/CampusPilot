// Practice exam: one sheet. What's on it (tick lectures), what it's shaped like (mixed, like one of the course's
// practice exams, or like a past exam you upload: only its format is used), how long. Then an exam with no feedback
// until the end, a score by lecture, and "Practice your weak spots".
// Questions come from the study sets already made, so starting one uses no AI (reading a template's format is one
// small request, once per template).
import { h, state, send, toast, plural, courseName, courseColor, lecturesFor, toggle, ai, $ } from "./core.js";
import { icon, star } from "../lib/icons.js";
import { allQuestions } from "../lib/quiz.js";
import { lectureKind, lectureTier, studyable } from "../lib/lecturekind.js";
import { examLectures, daysUntil } from "../lib/examplan.js";
import { bankMix, cleanShape, examCount, mixLine, pickExam, perQuestion, readiness, weakSpots } from "../lib/examshape.js";
import { itemLevel } from "../lib/checklist.js";
import { startSession } from "./runner.js";

const KEYS = ["checklists", "itemStats", "examShapes", "examSetup", "examResults"];
const store = () => chrome.storage.local.get(KEYS).catch(() => ({}));
const ruleFor = (courseId) => (state.settings.masteryLevel || {})[courseId] || "solid";
const kindOf = (l) => lectureKind(l, state.settings.lectureKindOverride || {}, state.settings.moduleKindOverride || {}, state.aiKinds || {});
const when = (iso) => new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
const inDays = (n) => (n <= 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days`);
const QUICK = 15, FULL = 50, MOST = 40;

/** The lectures an exam covers that are real study material (core lectures, or anything with a study set). */
export function covered(exam, allExams, lectures, checklists = {}) {
  return examLectures(exam, allExams.filter((x) => x.courseId === exam.courseId), lectures)
    .filter((l) => checklists[l.key] || (kindOf(l) === "lecture" && studyable(l) && lectureTier(l, state.settings.lectureTierOverride || {}, state.aiKinds || {}) === "priority"));
}
/** Readiness for every coming exam: [{ exam, days, ready, last }] (last: the latest practice exam's score in that course). */
export async function examsWithReadiness(exams, allExams) {
  const { checklists = {}, itemStats = {}, examResults = {} } = await store();
  const out = [];
  for (const exam of exams) {
    const lectures = await lecturesFor(exam.courseId).catch(() => []);
    const cov = covered(exam, allExams, lectures, checklists);
    out.push({ exam, days: daysUntil(exam.date), lectures: cov, ready: readiness({ lectures: cov, checklists, stats: itemStats, rule: ruleFor(exam.courseId) }), last: (examResults[exam.courseId] || []).slice(-1)[0] || null });
  }
  return out;
}
/** A small readiness meter: the bar (locked in blue, practiced green) with its number. */
export function readyMeter(r, { label = true } = {}) {
  const t = Math.max(1, r.total + Math.round(r.notSetUp * (r.total && r.lectures - r.notSetUp ? r.total / (r.lectures - r.notSetUp) : 15)));
  return h("div", { class: "ready", title: `Locked in counts fully, practiced counts half.${r.notSetUp ? ` ${plural(r.notSetUp, "lecture")} on this exam ${r.notSetUp === 1 ? "has" : "have"} no study set yet.` : ""}` },
    h("span", { class: "ready-bar", role: "img", "aria-label": `${r.pct}% ready` }, h("i", { class: "lk", style: `width:${(r.locked / t) * 100}%` }), h("i", { class: "pr", style: `width:${(r.practiced / t) * 100}%` })),
    label ? h("small", {}, h("b", {}, `${r.pct}% ready`), r.total ? ` · ${r.locked} of ${r.total} ideas locked in` : " · not curated yet", r.total && r.notSetUp ? ` · ${plural(r.notSetUp, "lecture")} not started` : "") : null);
}

// ---------- reading a template's format ----------
const SHAPE_ASK = (text) => `Below is the text of a past or practice exam from a university course. Describe only its FORMAT, never its content.
Reply with JSON: {"questions": <how many questions it has, counting each lettered or numbered sub-part as one>, "minutes": <the time allowed if the exam states it, otherwise null>, "mix": {"choice": <share that is multiple choice, true/false or matching>, "calc": <share that is numerical or worked problems>, "written": <share that is short answers, explanations, derivations or proofs>}, "style": "<one short plain sentence a student would recognize, for example: Mostly multi-part calculation problems, a few definitions>"}
The three shares add up to 1. If this isn't an exam at all, reply {"mix": null}.

${text}`;
async function askShape(text) {
  const { generate } = await import("../lib/gemini.js");
  const reply = (await generate([{ role: "user", parts: [{ text: SHAPE_ASK(String(text).slice(0, 14000)) }] }], { kind: "small", json: true })).text;
  return cleanShape(JSON.parse((String(reply).match(/\{[\s\S]*\}/) || ["{}"])[0]));
}
async function saveShape(key, shape) {
  const { examShapes = {} } = await store();
  examShapes[key] = { ...shape, at: Date.now() };
  await chrome.storage.local.set({ examShapes });
  return examShapes[key];
}
async function shapeOfLecture(courseId, l) {
  const r = await send("LECTURE_TEXT", { courseId, lecture: l, max: 14000 });
  if (!r?.text || r.text.length < 200) throw new Error("Couldn't read that practice exam. Try another one, or Mixed.");
  const shape = await askShape(r.text);
  if (!shape) throw new Error("That file doesn't look like an exam. Try another one, or Mixed.");
  return saveShape(l.key, { ...shape, title: l.title });
}
async function shapeOfUpload(courseId, file) {
  if (file.size > 30e6) throw new Error("That file is over 30 MB. Try a smaller one.");
  const buf = await file.arrayBuffer();
  let text = "";
  if (/\.(txt|md)$/i.test(file.name) || /^text\//.test(file.type)) text = new TextDecoder().decode(buf);
  else {
    const pdfjs = await import("../vendor/pdfjs/pdf.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdfjs/pdf.worker.mjs");
    const { analyzeFile } = await import("../lib/extract.js");
    text = (await analyzeFile(buf, { name: file.name, mime: file.type }, pdfjs))?.text || "";
  }
  if (text.replace(/\s+/g, " ").length < 200) throw new Error("Couldn't read any text in that file (a scan or photo won't work). Try a PDF with selectable text.");
  const shape = await askShape(text);
  if (!shape) throw new Error("That file doesn't look like an exam. Try another one, or Mixed.");
  return saveShape(`upload:${courseId}`, { ...shape, title: file.name.replace(/\.[a-z0-9]+$/i, "") }); // the file itself is not kept
}

// ---------- the sheet ----------
/** exam: the real exam this is practice for (from Home), if any. preselect: lecture keys to tick. */
export async function openPracticeExam(courseId, { exam = null, preselect = null } = {}) {
  const dlg = $("#sheet");
  (await import("./core.js")).trail("opened the practice exam sheet");
  const [st, lectures, bankAll, allExams] = await Promise.all([store(), lecturesFor(courseId).catch(() => []), allQuestions(courseId), send("ALL_EXAMS", { past: true }).catch(() => [])]);
  const { checklists = {}, itemStats = {}, examSetup = {} } = st;
  let shapes = st.examShapes || {};
  const bank = bankAll.filter((q) => q.type !== "card" && q.lectureKey);
  const byKey = new Map();
  for (const q of bank) { if (!byKey.has(q.lectureKey)) byKey.set(q.lectureKey, []); byKey.get(q.lectureKey).push(q); }
  const rule = ruleFor(courseId);
  // every lecture with questions, in the course's own order, then core lectures that have none yet (shown, not tickable)
  const rows = lectures.filter((l) => byKey.has(l.key) || (kindOf(l) === "lecture" && studyable(l) && lectureTier(l, state.settings.lectureTierOverride || {}, state.aiKinds || {}) === "priority"))
    .map((l) => ({ l, key: l.key, title: checklists[l.key]?.lecture?.title || l.title, n: byKey.get(l.key)?.length || 0, m: checklists[l.key] ? readiness({ lectures: [l], checklists, stats: itemStats, rule }) : null }));
  for (const [key, list] of byKey) if (!rows.some((r) => r.key === key)) rows.push({ l: { key, title: list[0].lectureTitle }, key, title: checklists[key]?.lecture?.title || list[0].lectureTitle || "A lecture", n: list.length, m: checklists[key] ? readiness({ lectures: [{ key }], checklists, stats: itemStats, rule }) : null });
  const usable = rows.filter((r) => r.n);
  const mine = allExams.filter((e) => e.courseId === courseId);
  const target = exam || mine.find((e) => Date.parse(e.date) > Date.now() - 864e5) || null;
  const lastPast = mine.filter((e) => Date.parse(e.date) < Date.now()).slice(-1)[0];
  const sinceKeys = target || lastPast ? new Set(examLectures(target || { courseId, date: new Date().toISOString(), title: "" }, mine, lectures).map((l) => l.key)) : null;
  const since = sinceKeys ? usable.filter((r) => sinceKeys.has(r.key)) : [];
  const templates = lectures.filter((l) => kindOf(l) === "exam" && studyable(l) && !/solution|answer key|\bkey\b/i.test(l.title)).slice(0, 4);

  const saved = examSetup[courseId];
  const P = {
    keys: new Set(preselect?.length ? preselect.filter((k) => byKey.has(k)) : exam && since.length ? since.map((r) => r.key) : saved?.keys?.filter((k) => byKey.has(k)).length ? saved.keys.filter((k) => byKey.has(k)) : (since.length ? since : usable).map((r) => r.key)),
    style: saved?.style && (saved.style === "mixed" || shapes[saved.style]) ? saved.style : "mixed",
    length: saved?.length || "quick", timed: !!saved?.timed,
  };
  if (!P.keys.size) usable.forEach((r) => P.keys.add(r.key));
  const direct = ai().direct;
  const body = h("div", { class: "sheet-in pex" });
  const making = new Set();
  let busy = "";

  const pool = () => usable.filter((r) => P.keys.has(r.key)).flatMap((r) => byKey.get(r.key));
  const shape = () => (P.style === "mixed" ? null : shapes[P.style] || null);
  const plan = (length = P.length) => {
    const qs = pool(), sh = shape(), mix = sh?.mix || bankMix(qs);
    const minutes = length === "real" && sh?.minutes ? sh.minutes : length === "full" ? FULL : QUICK;
    const ideas = new Set(qs.map((q) => (q.items?.[0] ? `${q.lectureKey}|${q.items[0]}` : q.id))).size;
    const count = Math.min(examCount(mix, minutes, sh), MOST, ideas);
    const pace = sh?.questions && sh?.minutes ? sh.minutes / sh.questions : perQuestion(mix);
    return { mix, minutes: Math.max(5, Math.round((count * pace) / 5) * 5), count, asked: minutes };
  };

  const draw = () => {
    const pl = plan();
    const pick = (keys) => { P.keys = new Set(keys); draw(); };
    const quick = (label, keys, title) => { const on = keys.length === P.keys.size && keys.every((k) => P.keys.has(k)); return h("button", { class: "chip" + (on ? " on" : ""), "aria-pressed": String(on), title, onclick: () => pick(keys) }, label); };
    const row = (r) => h("label", { class: "pex-row" + (r.n ? "" : " off") },
      h("input", { type: "checkbox", checked: P.keys.has(r.key), disabled: !r.n, onchange: (e) => { e.target.checked ? P.keys.add(r.key) : P.keys.delete(r.key); draw(); } }),
      h("span", { class: "grow" }, h("b", {}, r.title),
        r.n ? h("small", {}, `${plural(r.n, "question")}`, r.m?.total ? [" · ", r.m.locked ? h("span", { class: "lk" }, star(10), `${r.m.locked}/${r.m.total}`) : `${r.m.practiced}/${r.m.total} practiced`] : null)
          : h("small", {}, making.has(r.key) ? "Curating… ready in a few minutes." : "Not curated yet.")),
      !r.n && !making.has(r.key) && r.l.type ? h("button", { class: "btn tiny soft", onclick: async (e) => { e.preventDefault(); making.add(r.key); draw();
        try { await send("CURATE_FRONT", { courseId, lecture: r.l }); } catch (err) { making.delete(r.key); toast(err.message || "Couldn't start that.", { error: true }); draw(); } } }, "Curate now") : null,
      r.m?.total ? h("span", { class: "ready-bar mini", "aria-hidden": "true" }, h("i", { class: "lk", style: `width:${(r.m.locked / r.m.total) * 100}%` }), h("i", { class: "pr", style: `width:${(r.m.practiced / r.m.total) * 100}%` })) : null);

    const styleTile = (id, ico, title, sub, { onPick = null, disabled = false, extra = null } = {}) => h("button", { class: "pex-style" + (P.style === id ? " on" : ""), role: "radio", "aria-checked": String(P.style === id), disabled: disabled || !!busy,
      onclick: onPick || (() => { P.style = id; if (P.length === "real" && !shapes[id]?.minutes) P.length = "full"; draw(); }) },
      h("span", { class: "ico-wrap" }, busy === id ? h("span", { class: "spin" }) : icon(ico, 18)), h("span", { class: "grow" }, h("b", {}, title), h("small", {}, sub)), extra, P.style === id ? h("span", { class: "tick" }, icon("check", 14)) : null);
    const shapeSub = (sh, first) => (sh ? [mixLine(sh.mix), sh.questions ? `${sh.questions} questions` : "", sh.minutes ? `${sh.minutes} min` : ""].filter(Boolean).join(" · ") : first);
    const needAI = "Turn on practice first (Settings › Account)";
    const readThen = (id, fn) => async () => {
      if (shapes[id]) { P.style = id; return draw(); }
      busy = id; draw();
      try { shapes = { ...shapes, [id]: await fn() }; P.style = id; if (shapes[id].minutes) P.length = "real"; }
      catch (e) { toast(e.message || "Couldn't read that exam's format.", { error: true, ms: 8000 }); }
      busy = ""; draw();
    };
    const up = shapes[`upload:${courseId}`];
    const fileIn = h("input", { type: "file", accept: ".pdf,.docx,.pptx,.txt,application/pdf", hidden: true, onchange: async (e) => {
      const f = e.target.files?.[0]; if (!f) return;
      delete shapes[`upload:${courseId}`];
      await readThen(`upload:${courseId}`, () => shapeOfUpload(courseId, f))();
    } });

    const real = shape()?.minutes || 0;
    const lengths = [["quick", "Quick", QUICK], ...(real && Math.abs(real - FULL) <= 10 ? [] : [["full", "Full", FULL]]), ...(real ? [["real", "Like the real one", real]] : [])];
    // Few questions: Quick and Full would be the same exam, so there is one choice.
    if (plan("quick").count >= plan("full").count && lengths.length >= 2 && lengths[1][0] === "full") { lengths.splice(0, 2, ["full", "All of it", FULL]); }
    if (!lengths.some(([id]) => id === P.length)) P.length = real && lengths.some(([id]) => id === "real") ? "real" : lengths[0][0];
    const none = !P.keys.size || !pl.count;
    body.replaceChildren(
      h("div", { class: "sheet-head" }, h("span", { class: "pex-badge" }, icon("timer", 18)), h("div", { class: "grow" }, h("b", {}, "Practice exam"), h("div", { class: "meta" }, courseName(courseId))),
        h("button", { class: "ghost", "aria-label": "Close", onclick: () => dlg.close() }, icon("close", 18))),
      target ? h("div", { class: "pex-for" }, icon("calendar", 15), h("span", { class: "grow" }, h("b", {}, target.title), ` · ${when(target.date)}`), h("span", { class: `pill ${daysUntil(target.date) <= 3 ? "now" : "soon"}` }, inDays(daysUntil(target.date)))) : null,

      h("div", { class: "sheet-sec" }, h("div", { class: "sheet-label" }, "1 · What's on it", h("span", {}, `${P.keys.size} of ${plural(usable.length, "lecture")}`)),
        usable.length ? h("div", { class: "chips pex-quick" },
          since.length && since.length < usable.length ? quick(lastPast ? "Since the last exam" : "This exam", since.map((r) => r.key), "The lectures posted since the previous exam") : null,
          quick("Everything so far", usable.map((r) => r.key)), P.keys.size ? h("button", { class: "chip", onclick: () => pick([]) }, "Clear") : null) : null,
        rows.length ? h("div", { class: "pex-list" }, rows.map(row))
          : h("div", { class: "note" }, "Nothing curated in this course yet. Open a lecture from its Lectures list to put it first.")),

      h("div", { class: "sheet-sec" }, h("div", { class: "sheet-label" }, "2 · What it's like"),
        h("div", { class: "pex-styles", role: "radiogroup", "aria-label": "Exam style" },
          styleTile("mixed", "shuffle", "Mixed", pool().length ? `${mixLine(bankMix(pool()))}, in random order` : "A bit of everything from your lectures"),
          templates.map((l) => styleTile(l.key, "file", `Like “${l.title}”`, shapeSub(shapes[l.key], direct ? "Reads its format once: how many questions, what kind" : needAI), { disabled: !direct && !shapes[l.key], onPick: readThen(l.key, () => shapeOfLecture(courseId, l)) })),
          styleTile(`upload:${courseId}`, "upload", up ? `Like “${up.title}”` : "Like a past exam you upload", shapeSub(up, direct ? "Only its format is used. The file isn't kept." : needAI), { disabled: !direct && !up,
            onPick: up ? readThen(`upload:${courseId}`, null) : () => fileIn.click(),
            extra: up ? h("span", { class: "linkish pex-swap", role: "button", tabindex: 0, onclick: (e) => { e.stopPropagation(); fileIn.click(); } }, "Change") : null }), fileIn)),

      h("div", { class: "sheet-sec" }, h("div", { class: "sheet-label" }, "3 · How long"),
        h("div", { class: "presets pex-len", role: "radiogroup", "aria-label": "Length", style: `grid-template-columns:repeat(${lengths.length},1fr)` }, lengths.map(([id, label]) => { const p = plan(id); return h("button", { role: "radio", "aria-checked": String(P.length === id), class: "preset" + (P.length === id ? " on" : ""), onclick: () => { P.length = id; draw(); } },
          h("b", {}, label), h("small", {}, p.count ? `About ${p.minutes} min · ${plural(p.count, "question")}` : "Pick a lecture")); })),
        toggle("Timer", `Counts down from ${pl.minutes} minutes and hands in when time's up`, P.timed, (v) => { P.timed = v; })),

      h("button", { class: "btn block pex-start", disabled: none || !!busy, onclick: start }, icon("play", 16), none ? " Pick a lecture with questions" : ` Start · ${plural(pl.count, "question")}`),
      h("p", { class: "pex-foot" }, "No answers until the end, like the real thing. Then your score by lecture and your weak spots."));
  };

  async function start() {
    const pl = plan(), sh = shape();
    const groups = usable.filter((r) => P.keys.has(r.key)).map((r) => ({ key: r.key, questions: byKey.get(r.key) }));
    const list = pickExam(groups, { count: pl.count, mix: pl.mix, stats: itemStats, rule, ordered: !!sh });
    if (!list.length) return toast("Pick at least one lecture with questions.", { error: true });
    const keys = [...P.keys];
    examSetup[courseId] = { keys, style: P.style, length: P.length, timed: P.timed, at: Date.now() };
    await chrome.storage.local.set({ examSetup }).catch(() => {});
    dlg.close();
    await runExam(courseId, list, { keys, minutes: pl.minutes, timed: P.timed, bank, forExam: target });
  }
  draw();
  dlg.replaceChildren(body);
  if (!dlg.open) dlg.showModal();
}

// ---------- the exam, and what comes after ----------
async function runExam(courseId, list, { keys, minutes, timed, bank, forExam = null }) {
  const title = `${courseName(courseId)}: practice exam`;
  const grade = (r) => (r.grade === "right" ? 1 : r.grade === "partial" ? 0.5 : 0);
  await startSession(list, { mode: "exam", title, timed, minutes, pexam: true, byLabel: "By lecture",
    onDone: async ({ results }) => {
      const graded = results.filter((r) => r.grade); if (!graded.length) return;
      const { examResults = {} } = await store();
      const by = {};
      for (const r of graded) { const q = list.find((x) => x.id === r.id); const k = q?.lectureKey || "other"; (by[k] ||= { right: 0, n: 0 }); by[k].right += grade(r); by[k].n++; }
      (examResults[courseId] ||= []).push({ at: Date.now(), pct: Math.round((graded.reduce((a, r) => a + grade(r), 0) / graded.length) * 100), n: graded.length, keys, by });
      examResults[courseId] = examResults[courseId].slice(-30);
      await chrome.storage.local.set({ examResults }).catch(() => {});
    },
    // under the score: the weak spots, and one button to work on them
    extra: ({ results, close }) => {
      const rowsBy = new Map();
      for (const r of results.filter((x) => x.grade)) { const q = list.find((x) => x.id === r.id); if (!q) continue; const k = q.lectureKey; if (!rowsBy.has(k)) rowsBy.set(k, { key: k, t: q.lectureTitle || "A lecture", right: 0, n: 0, missed: [] }); const o = rowsBy.get(k); o.right += grade(r); o.n++; if (r.grade !== "right") o.missed.push(q); }
      const spots = weakSpots([...rowsBy.values()].map((o) => ({ ...o, p: o.right / o.n })));
      if (!spots.length) return h("div", { class: "pex-clean" }, star(18), h("div", {}, h("b", {}, "Nothing missed"), h("small", {}, forExam ? `That's how you want to walk into ${forExam.title}.` : "A clean exam. Try a longer one, or add more lectures.")));
      const go = async () => {
        const { itemStats = {} } = await store(); const rule = ruleFor(courseId);
        const picked = [], used = new Set();
        const add = (q) => { const k = q.group || q.id; if (!used.has(k) && picked.length < 12) { used.add(k); picked.push(q); } };
        for (const s of spots) {
          const missedItems = new Set(s.missed.flatMap((q) => q.items || []));
          const mine = bank.filter((q) => q.lectureKey === s.key && q.v === 2 && q.type !== "explain");
          // a different version of each missed question first, then the lecture's other shaky ideas
          mine.filter((q) => (q.items || []).some((i) => missedItems.has(i)) && !s.missed.some((m) => m.id === q.id)).slice(0, 3).forEach(add);
          s.missed.slice(0, 2).forEach(add);
          mine.filter((q) => itemLevel(itemStats[s.key]?.[q.items?.[0]], rule) !== "mastered").sort(() => Math.random() - 0.5).slice(0, 2).forEach(add);
        }
        close();
        await startSession(picked, { mode: "practice", title: "Your weak spots", versions: bank.filter((q) => q.v === 2) });
      };
      return h("div", { class: "card pex-weak" }, h("h3", {}, spots.length === 1 ? "Your weak spot" : `Your ${spots.length} weak spots`),
        spots.map((s, i) => h("div", { class: "pex-spot" }, h("span", { class: "n" }, String(i + 1)), h("span", { class: "grow" }, h("b", {}, s.t), h("small", {}, `${s.right % 1 ? s.right.toFixed(1) : s.right} of ${s.n} right`)), h("span", { class: "meter" }, h("i", { style: `width:${Math.round(s.p * 100)}%` })))),
        h("button", { class: "btn block", onclick: go }, icon("target", 16), spots.length === 1 ? " Practice your weak spot" : ` Practice your ${spots.length} weak spots`),
        h("small", { class: "meta" }, "About 10 minutes, with answers as you go."));
    } });
}

// ---------- Courses › Lectures ----------
/** The button at the top of a course's Lectures. Hidden until the course has questions to draw on. */
export async function entryTile(courseId) {
  const bank = (await allQuestions(courseId)).filter((q) => q.type !== "card" && q.lectureKey);
  if (bank.length < 5) return null;
  const allExams = await send("ALL_EXAMS", { past: true }).catch(() => []);
  const next = allExams.find((e) => e.courseId === courseId && daysUntil(e.date) >= 0 && daysUntil(e.date) <= 21);
  const r = next ? (await examsWithReadiness([next], allExams).catch(() => []))[0] : null;
  const { examResults = {} } = await store();
  const last = (examResults[courseId] || []).slice(-1)[0];
  return h("button", { class: "pex-entry", onclick: () => openPracticeExam(courseId, { exam: next || null }) },
    h("span", { class: "pex-badge" }, icon("timer", 20)),
    h("span", { class: "grow" }, h("b", {}, "Practice exam"),
      h("small", {}, next ? `${next.title} ${inDays(daysUntil(next.date))}${r?.ready?.lectures ? ` · ${r.ready.pct}% ready` : ""}` : last ? `Last one: ${last.pct}%. Pick lectures and go again.` : "Pick the lectures, get an exam, see your weak spots"),
      r?.ready?.lectures ? readyMeter(r.ready, { label: false }) : null),
    h("span", { class: "go" }, icon("chevron", 18)));
}

// ---------- Home ----------
/** "Exams coming up", with how ready you are for each and one button to practice for it. */
export async function examsCard(allExams, { days: within = 21, skipToday = false } = {}) {
  // On Home, today's exam has its own card (or the student dismissed it), so no countdown row offering a practice exam
  const soon = allExams.filter((e) => Date.parse(e.date) > Date.now() - 864e5 && Date.parse(e.date) < Date.now() + within * 864e5 && !(skipToday && daysUntil(e.date) <= 0)).slice(0, 5);
  if (!soon.length) return null;
  const list = await examsWithReadiness(soon, allExams).catch(() => soon.map((exam) => ({ exam, days: daysUntil(exam.date), ready: null, last: null, lectures: [] })));
  return h("div", { class: "card exams-card" }, h("h3", {}, "Exam countdown"),
    list.map(({ exam: e, days, ready, last }) => h("div", { class: "exam-row" },
      h("div", { class: "exam-top" }, h("span", { class: "dot", style: `background:${courseColor(e.courseId)}` }),
        h("div", { class: "grow" }, h("b", {}, `${e.course}: ${e.title}`), h("div", { class: "meta" }, when(e.date), last ? ` · last practice exam ${last.pct}%` : "")),
        h("span", { class: `pill ${days <= 3 ? "now" : days <= 10 ? "soon" : ""}` }, inDays(days))),
      ready && ready.lectures ? readyMeter(ready) : null,
      h("div", { class: "exam-acts" }, h("button", { class: "btn small", onclick: () => openPracticeExam(e.courseId, { exam: e }) }, icon("timer", 14), " Practice exam")))));
}
/** The morning of an exam: one calm card. */
export async function examDayCard(allExams) {
  const today = allExams.filter((e) => daysUntil(e.date) === 0 && Date.parse(e.date) > Date.now() - 2 * 3600e3);
  if (!today.length) return null;
  const { examDaySeen } = await chrome.storage.local.get("examDaySeen").catch(() => ({}));
  const stamp = new Date().toDateString();
  const list = (await examsWithReadiness(today, allExams).catch(() => [])).filter((x) => examDaySeen?.[`${x.exam.courseId}:${x.exam.title}`] !== stamp);
  if (!list.length) return null;
  return h("div", { class: "exam-day" }, list.map(({ exam: e, ready, lectures }) => {
    const t = new Date(e.date), timeSet = t.getHours() + t.getMinutes() > 0;
    const hide = async (ev) => { const cur = (await chrome.storage.local.get("examDaySeen")).examDaySeen || {}; await chrome.storage.local.set({ examDaySeen: { ...cur, [`${e.courseId}:${e.title}`]: stamp } }); ev.target.closest(".exam-day-card")?.remove(); };
    const warm = async () => { const { openFlashcards, courseScope } = await import("./sheet.js"); const sc = await courseScope(e.courseId); openFlashcards({ ...sc, kind: "module", title: `${e.course}: ${e.title}`, lectures: lectures.length ? lectures : sc.lectures, rulesOnly: true }); };
    return h("div", { class: "exam-day-card" }, h("span", { class: "big-star" }, star(26)),
      h("div", { class: "grow" }, h("small", { class: "eyebrow" }, "Exam today"), h("b", {}, `${e.course}: ${e.title}${timeSet ? ` at ${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""}`),
        h("p", {}, ready?.locked ? `You've locked in ${plural(ready.locked, "idea")}${ready.practiced ? ` and practiced ${ready.practiced} more` : ""}. That work is done and it's yours.` : "You've done the reading. Trust it.", " No cramming today: a quick look at the key rules, then go."),
        h("div", { class: "actions" }, ready?.total ? h("button", { class: "btn small", onclick: warm }, "Flip through the key rules") : null, h("button", { class: "btn small soft", onclick: hide }, "Got it"))));
  }));
}
/** Monday: last week in one card, and what this week holds. Shown until dismissed, that week only. */
export async function mondayRecap(allExams) {
  const now = new Date(), day = (now.getDay() + 6) % 7;
  if (day > 1) return null; // Monday, or Tuesday if Monday was missed
  const thisWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day).getTime();
  const { recapSeen, examResults = {} } = await chrome.storage.local.get(["recapSeen", "examResults"]).catch(() => ({}));
  if (recapSeen === thisWeek) return null;
  const { weekProgress } = await import("./mastery.js");
  const last = await weekProgress({ hidden: state.settings.hiddenCourses || [], start: thisWeek - 7 * 864e5, end: thisWeek }).catch(() => null);
  if (!last || !(last.locked || last.practiced)) return null;
  const exams = Object.values(examResults).flat().filter((r) => r.at >= thisWeek - 7 * 864e5 && r.at < thisWeek);
  const coming = allExams.filter((e) => { const d = daysUntil(e.date); return d >= 0 && d <= 7 - day; });
  const dismiss = async (ev) => { await chrome.storage.local.set({ recapSeen: thisWeek }); ev.target.closest(".recap")?.remove(); };
  const stat = (n, label, cls = "") => h("div", { class: "recap-stat " + cls }, h("b", {}, cls === "lk" ? star(15) : null, String(n)), h("small", {}, label));
  return h("div", { class: "card recap" }, h("div", { class: "recap-head" }, h("div", { class: "grow" }, h("small", { class: "eyebrow" }, "Last week"), h("b", {}, last.locked >= 10 ? "A strong week" : last.locked ? "Good work last week" : "You got started last week")),
      h("button", { class: "ghost", "aria-label": "Dismiss", onclick: dismiss }, icon("close", 16))),
    h("div", { class: "recap-stats" }, stat(last.locked, last.locked === 1 ? "idea locked in" : "ideas locked in", "lk"), stat(last.practiced, "practiced", "pr"), stat(last.days.size, last.days.size === 1 ? "day you studied" : "days you studied"),
      exams.length ? stat(`${Math.max(...exams.map((r) => r.pct))}%`, exams.length === 1 ? "practice exam" : "best practice exam") : null),
    coming.length ? h("div", { class: "recap-next" }, icon("calendar", 15), h("span", { class: "grow" }, "This week: ", coming.map((e, i) => [i ? ", " : "", h("b", {}, `${e.course} ${e.title}`), ` ${new Date(e.date).toLocaleDateString([], { weekday: "long" })}`])),
      h("button", { class: "btn small", onclick: () => openPracticeExam(coming[0].courseId, { exam: coming[0] }) }, "Practice exam")) : h("div", { class: "meta" }, "No exams this week. A few minutes a day keeps what you locked in."));
}
