// Requests the student starts (a practice exam, a study plan, grade weights, a question about a lecture): they run
// right here with the student's own key (sidepanel/direct.js) and the result is added by itself. Lecture practice is
// curated in the background instead (lib/curator.js).
import { h, $, send, toast, state, ai, views, rerender, plural, act, smoothBar } from "./core.js";
import { parseQuizReply, findReplyBlock, parseWeightsReply } from "../lib/ai.js";
import { ledgerFromCanvas } from "../lib/grades.js";
import { toRecords, addQuestions, addQuiz } from "../lib/quiz.js";
import { assignTopics, mergeTopics } from "../lib/topics.js";
import { replyProgress } from "../lib/finished.js";
import { icon } from "../lib/icons.js";
import { runDirect, openAnswer, directWatchText, stopDirect, rerunPending } from "./direct.js";

const PENDING_KEY = "aiPending";
export const MAX_ATTACH_BYTES = 30e6;

/** Practice is turned on (a key is set up)? If not, the setup opens. Resolves true when it's ready. */
export async function ensureAi() {
  if (ai().direct) return true;
  return (await import("./aisetup.js")).openAiSetup();
}

/**
 * Runs a request here and adds its result. expect: what comes back (quiz, checklist, weights, schedule, sizes,
 * priorities), or nothing for an answer to read (study guide, a question about a lecture, search).
 * chat.fallback(): an older way of continuing a lecture's chat; here the whole request is always sent.
 */
export async function handToAI(text, { expect = null, meta = {}, title = "", files = [], chat = null } = {}) {
  if (!(await ensureAi())) throw new Error("Turn on practice first.");
  let req = { text, files };
  if (chat?.fallback) { const f = await chat.fallback(); req = { text: f.text, files: f.files || [] }; }
  if (!expect) return openAnswer({ ...req, title });
  await runDirect("gemini", { ...req, expect, meta, title }, { importReply });
}

export async function cancelPending() {
  if (state.pending?.direct) stopDirect();
  state.pending = null;
  state.watch = null;
  await chrome.storage.local.remove(PENDING_KEY);
  rerender();
}

// If the lecture menu is open when a result arrives, redraw it so it shows the new checklist or part.
async function refreshSheet() {
  const dlg = $("#sheet");
  if (!dlg?.open || !state.sheetScope) return;
  const { openSheet } = await import("./sheet.js");
  await openSheet(state.sheetScope).catch(() => {});
}

// ---------- adding the result ----------
export async function importReply(text) {
  const kind = findReplyBlock(text);
  const p = state.pending;
  if (!kind) throw new Error("That didn't come back in the right shape. Try again.");
  if (!replyProgress(kind, text).done) {
    if (state.pending) { state.watch = { ...(state.watch || {}), phase: "failed", why: "It stopped before it finished." }; rerender(); }
    throw new Error("That stopped before it finished, so nothing was added. Try again.");
  }
  if (kind === "sizes" || kind === "priorities") {
    const meta = p?.expect === kind ? p.meta : null;
    if (!meta) throw new Error("Start your study plan from Home first.");
    const P = await import("./plan.js");
    await (kind === "sizes" ? P.importSizes(text, meta) : P.importPriorities(text, meta));
    await cancelPending();
    return true;
  }
  if (kind === "schedule") {
    const meta = p?.expect === "schedule" ? p.meta : null;
    if (!meta?.courses) throw new Error("Open Study schedule and find your class times first.");
    const { importSchedule } = await import("./weekai.js");
    await importSchedule(text, meta);
    await cancelPending();
    return true;
  }
  if (kind === "weights") {
    const meta = p?.expect === "weights" ? p.meta : null;
    if (!meta?.courseId) throw new Error("Open the course's Grades page first.");
    const { weights, note } = parseWeightsReply(text);
    const data = await send("GRADE_DATA", { courseId: meta.courseId, skipSyllabus: true });
    data.syllabusWeights = weights;
    data.weightSource = { kind: "ai", name: "your syllabus" };
    const built = ledgerFromCanvas(data);
    const { ledger = {} } = await chrome.storage.local.get("ledger");
    ledger[meta.courseId] = { ...built, note: built.note + (note ? ` Note: ${note}` : ""), v: 3, at: Date.now(), canvasScore: data.current_score };
    await chrome.storage.local.set({ ledger });
    await cancelPending();
    toast(`Weights added: ${weights.map((w) => `${w.name} ${w.weight}%`).join(", ")}`, { ms: 8000 });
    views.openGrades?.(meta.courseId);
    return true;
  }
  if (kind === "checklist") {
    const meta = p?.expect === "checklist" ? p.meta : null;
    if (!meta?.lecture) throw new Error("Open the lecture first.");
    const { importChecklist } = await import("./mastery.js");
    await importChecklist(text, meta);
    await cancelPending();
    await refreshSheet();
    rerender();
    return true;
  }
  if (kind === "quiz" && p?.expect === "quiz" && p.meta?.v2) {
    const { importV2 } = await import("./mastery.js");
    const records = await importV2(text, p.meta);
    await cancelPending();
    await refreshSheet();
    if (p.meta.startAfter) {
      const { startSession } = await import("./runner.js");
      await startSession(records, { mode: "assessment", title: `${p.meta.scopeTitle || "Lecture"}: fresh assessment` });
    }
    rerender();
    return true;
  }
  if (kind === "quiz") {
    const meta = p?.expect === "quiz" ? p.meta : null;
    if (!meta?.courseId) throw new Error("Pick a course for these questions first.");
    const qs = parseQuizReply(text);
    const records = toRecords(qs, { courseId: meta.courseId, lectures: meta.lectures || [] });
    const added = await addQuestions(records);
    if (qs.topics?.length) {
      const { lectureTopics = {} } = await chrome.storage.local.get("lectureTopics");
      await chrome.storage.local.set({ lectureTopics: mergeTopics(lectureTopics, assignTopics(qs.topics, { lectures: meta.lectures || [], records })) });
    }
    // Every set becomes a named quiz you can retake ("Quiz 1", "Quiz 2", …).
    const quiz = await addQuiz({ courseId: meta.courseId, lectureKeys: (meta.lectures || []).map((l) => l.key).filter(Boolean), scopeTitle: meta.title || p?.title || "", questionIds: records.map((r) => r.id) });
    state.bank = null;
    state.imported = { count: qs.length, added, meta, quiz, title: `${meta.title || p?.title || ""} · ${quiz.name}` };
    await cancelPending();
    toast(`${quiz.name} saved: ${plural(records.length, "question")}`, { ms: 5000 });
  } else throw new Error("That didn't come back in the right shape. Try again.");
  rerender();
  return true;
}

export async function restorePending() {
  const { [PENDING_KEY]: p } = await chrome.storage.local.get(PENDING_KEY);
  if (p?.direct && Date.now() - p.at < 3 * 3600e3) {
    // The panel was closed while this was running: run it again (the request was kept).
    state.pending = p;
    setTimeout(() => { if (state.pending === p) rerunPending({ importReply }).catch(() => {}); }, 800);
  } else if (p) chrome.storage.local.remove(PENDING_KEY);
}

// ---------- progress for a request the student started: one slim line with a bar ----------
views.paintWatch = () => paintWatch();
const measureDock = () => { const el = $(".card.banner.wait"); document.body.style.setProperty("--dock", el ? `${el.offsetHeight}px` : "0px"); };
function paintWatch() {
  const box = $("#wait-progress");
  if (!box) return;
  requestAnimationFrame(measureDock);
  const t = directWatchText();
  box.querySelector(".wait-label").textContent = t.label;
  const bar = box.querySelector(".loadbar");
  bar.classList.toggle("indeterminate", t.pct == null);
  bar.classList.toggle("cut", !!t.cut);
  // smooth: glides to each reading and keeps moving between them (core.js › smoothBar)
  if (t.pct == null) { bar.firstChild.__sb?.stop(); bar.firstChild.__sb = null; bar.firstChild.style.width = ""; }
  else (bar.firstChild.__sb ||= smoothBar(bar.firstChild, { start: t.pct / 100 })).set(t.pct / 100);
}

views.banner = () => {
  const box = $("#banner");
  box.replaceChildren();
  if (state.pending) {
    const q = state.pending;
    const t = directWatchText();
    box.append(h("div", { class: `card banner wait slim${t.cut ? " is-cut" : ""}`, title: q.title || "" },
      h("div", { class: "wait-row" },
        h("div", { id: "wait-progress", class: "grow", role: "status", "aria-live": "polite" },
          h("b", { class: "wait-label" }, t.label),
          h("div", { class: `loadbar${t.pct == null ? " indeterminate" : ""}${t.cut ? " cut" : ""}`, role: "progressbar", "aria-label": "Progress" }, (() => { const sp = h("span", { style: t.pct == null ? "" : `width:${t.pct}%` }); if (t.pct != null) (sp.__sb = smoothBar(sp, { start: t.pct / 100 })).set(t.pct / 100); return sp; })())),
        t.cut ? act("Try again", () => rerunPending({ importReply }), { cls: "btn small", busyLabel: "Starting…" }) : null,
        h("button", { class: "x-btn", title: "Cancel", "aria-label": "Cancel", onclick: () => cancelPending() }, icon("close", 16)))));
    requestAnimationFrame(measureDock);
  } else requestAnimationFrame(measureDock);
  if (state.imported) {
    const im = state.imported;
    box.append(h("div", { class: "card banner ok" },
      h("div", { class: "row" }, h("span", { class: "okdot", "aria-hidden": "true" }, icon("check", 16)),
        h("div", { class: "grow" }, h("b", {}, `${im.quiz.name} is ready: ${plural(im.count, "question")}`),
          h("div", { class: "meta" }, im.title || ""))),
      h("div", { class: "actions" },
        h("button", { class: "btn small", onclick: () => { state.imported = null; views.takeQuiz?.(im.quiz); } }, `Take ${im.quiz.name}`),
        h("button", { class: "btn small soft", onclick: () => { state.imported = null; rerender(); } }, "Later"))));
  }
};
