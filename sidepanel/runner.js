// In-app practice: multiple choice, true/false, short answer (self-graded), flashcards. Keyboard friendly.
import { h, $, state, toast, plural, courseName, lecturesFor } from "./core.js";
import { schedule, putQuestions, saveSession, suggestShort, weakTopics, accuracy, recordAttempt } from "../lib/quiz.js";
import { icon, star } from "../lib/icons.js";
import { rich } from "../lib/rich.js";
import { setupV2, drawV2, gradeExplainLater, keyV2 } from "./qviews.js";
import { prepare, filled } from "../lib/qtypes.js";
import { recordItems, allItems, itemLevel } from "../lib/checklist.js";
import * as sound from "./sound.js";

// Lecture checklists (for "Stuck?" notes and per-item mastery), loaded when a session starts.
let CHECKLISTS = {};
const prep = (q) => (q.v === 2 ? { ...q, _setup: setupV2(q), _inst: prepare(q) } : shuffleOptions(q));

const LETTERS = "ABCDEF";
let S = null; // current session
let lastFocus = null;

export function shuffled(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
// Options are shuffled every time, so you learn the answer rather than its position.
// "All/none of the above" and "Both A and B" stay last, where they make sense.
const PINNED = /\b(all|none|both|neither) of the above\b|^(both|neither)\b.*\b(and|nor)\b|^[a-f] and [a-f]$/i;
function shuffleOptions(q) {
  if (q.type !== "mcq") return q;
  const idx = q.options.map((_, i) => i);
  const pinned = idx.filter((i) => PINNED.test(q.options[i]));
  return { ...q, _order: [...shuffled(idx.filter((i) => !pinned.includes(i))), ...pinned] };
}

/**
 * questions: bank records; mode: practice | review | exam | weak | cards | mastery | assessment
 * versions: other versions of these questions (mastery mode retries a missed question in different words)
 */
// demo: the tour's sample quiz. Works like a real one, but nothing is saved; onClose runs when it's closed.
// place / minutes: "Part 2 of 4" and about how long it takes (lecture parts). next: what the summary offers afterwards.
// browse: flashcards open to flip through, with no grading (the "Quiz me" switch turns grading on).
export async function startSession(questions, { mode = "practice", title = "Practice", timed = false, quizId = null, versions = [], onDone = null, demo = false, onClose = null, place = "", minutes = 0, next: nextUp = null, pexam = false, byLabel = "By topic", extra = null, browse = false, sheet = null } = {}) {
  import("./core.js").then((m) => m.trail(`started ${mode} (${questions.length} questions)`)).catch(() => {});
  if (!questions.length) { toast("No questions to practice yet.", { error: true }); return; }
  lastFocus = document.activeElement;
  CHECKLISTS = (await chrome.storage.local.get("checklists")).checklists || {};
  S = {
    mode, title, quizId, versions, onDone, demo, onClose, retried: new Set(), help: {}, ui: {},
    list: questions.map(prep), i: 0, results: [], picked: null, revealed: false, typed: "",
    exam: mode === "exam" || mode === "assessment", cards: mode === "cards", started: Date.now(), times: {}, shownAt: Date.now(),
    place, minutes, nextUp, browse: mode === "cards" && browse, sheet, flipped: false,
    streak: 0, run: 0, dim: 0, fx: null, shown: new Set(), gain: { practiced: new Set(), locked: new Set() },
    endsAt: timed ? Date.now() + (pexam && minutes ? minutes : Math.max(5, Math.round(questions.length * 1.5))) * 6e4 : null, pexam, byLabel, extra,
  };
  // Worked-out problems fade in: the first time, every step but the last is done for you; the next time, the first
  // half; after that you do it all. (Counted by how often you've got this problem right, in any wording.)
  for (const q of S.list) q._fade = fadeFor(q);
  await sound.soundState({ force: true });
  $("#runner").hidden = false;
  document.body.classList.add("running");
  TIMER_HIDDEN = !!(await chrome.storage.local.get("timerHidden")).timerHidden;
  draw();
  S.timer = setInterval(() => { if (S.endsAt && Date.now() >= S.endsAt) finish(); else drawClock(); }, 1000);
}

function fadeFor(q) {
  if (q.v !== 2 || q.type !== "steps" || S.mode !== "mastery") return 0;
  const n = q.data?.steps?.length || 0;
  const rights = (q.right || 0) + S.versions.filter((v) => v.id !== q.id && q.group && v.group === q.group).reduce((a, v) => a + (v.right || 0), 0);
  return n < 2 ? 0 : rights < 1 ? n - 1 : rights < 2 ? Math.floor(n / 2) : 0;
}

const doneLine = () => (!S.place ? "Round done" : /whole lecture/i.test(S.place) ? "Lecture done" : `${S.place.replace(/ of \d+$/, "")} done`);

function close() {
  if (S?.timer) clearInterval(S.timer);
  const after = S?.onClose;
  S = null;
  if (after) setTimeout(after, 0);
  $("#runner").hidden = true;
  document.body.classList.remove("running");
  state.bank = null;
  state.onRunnerClose?.();
  lastFocus?.focus?.();
}

const cur = () => S.list[S.i];
const correctIndex = (q) => q.answer;
const displayOptions = (q) => (q._order || q.options.map((_, i) => i)).map((orig) => ({ orig, text: q.options[orig] }));

let TIMER_HIDDEN = false;
const mmss = (ms) => { const t = Math.max(0, Math.round(ms / 1000)); return t >= 3600 ? `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}` : `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
function drawClock() {
  const el = $("#runner .clock");
  if (!el || !S) return;
  if (S.endsAt) { el.textContent = mmss(S.endsAt - Date.now()); return; }
  el.textContent = TIMER_HIDDEN ? "Show time" : mmss(Date.now() - S.started);
}
// Time spent on each question (first look until answered), for the results and for planning.
function stamp(q) { if (q && S.times[q.id] == null) S.times[q.id] = Date.now() - S.shownAt; }

function header() {
  const quiet = S.exam || S.cards; // no sounds or streak where there's no feedback as you go
  const st = { off: !sound.soundNow() };
  const mute = quiet ? null : h("button", { class: "ghost rn-mute" + (st.off ? " off" : ""), "aria-pressed": String(st.off), "aria-label": st.off ? "Sound is off. Turn it on" : "Mute sound",
    title: "Mute sound (Default: muted in class)",
    onclick: async () => { const now = await sound.soundState({ force: true }); await sound.setMuted(now.on ? true : false); if (!now.on && now.inClass) toast("Sounds stay off during your class times. They come back afterwards.", { ms: 5000 }); else if (!now.on && now.off) toast("Sounds are off in Settings › Appearance.", { ms: 5000 }); draw(); } },
    speaker(st.off));
  // The run of right answers: shows from 3, dims a step with each miss, brightens again with each right answer.
  const pill = !quiet && S.streak >= 3 && S.i < S.list.length ? h("span", { class: `streak-pill dim${S.dim}${S.fx === "right" ? " bump" : ""}${S.fx === "right" && (S.streak === 5 || S.streak === 10) ? " shimmer" : ""}`, title: `${S.streak} right`, "aria-label": `${S.streak} right answers` }, star(13), String(S.streak)) : null;
  const sub = S.demo ? "Sample quiz: nothing here is saved" : S.pexam ? "Practice exam · answers at the end" : S.mode === "assessment" ? "Assessment: results at the end" : S.exam ? "Exam mode: answers at the end"
    : S.cards ? (S.browse ? "Flashcards: flip through them" : "Flashcards: quiz me") : S.mode === "mastery" ? ([S.place, S.minutes ? `about ${S.minutes} min` : ""].filter(Boolean).join(" · ") || "Missed ones come back")
    : S.mode === "testout" ? "Quick check: what you get right counts" : S.mode === "review" ? "Review" : S.mode === "mixed" ? `Mixed review${S.minutes ? ` · about ${S.minutes} min` : ""}` : S.quizId ? "Quiz" : "Practice";
  const quizMe = S.cards && S.i < S.list.length ? h("label", { class: "rn-quizme", title: "Grade yourself on each card (Got it / Missed it). Only this moves the cards' review schedule; flipping through never does." },
    h("input", { type: "checkbox", role: "switch", checked: !S.browse, onchange: (e) => { S.browse = !e.target.checked; S.flipped = false; S.revealed = false; chrome.storage.local.set({ cardsQuizMe: !S.browse }).catch(() => {}); draw(); } }), h("span", {}, "Quiz me")) : null;
  // The count is of the round's own questions; ones that come back don't make it longer.
  const own = S.list.filter((q) => !q._retry), total = own.length || S.list.length;
  const again = S.i < S.list.length && !!S.list[S.i]?._retry;
  const at = S.i >= S.list.length ? total : S.list.slice(0, S.i + 1).filter((q) => !q._retry).length;
  return h("div", { class: "rn-head" },
    h("button", { class: "ghost", "aria-label": "Close practice", title: "Close (Esc)", onclick: confirmClose }, icon("close", 20)),
    h("div", { class: "grow" }, h("b", {}, S.title), h("div", { class: "meta" }, sub)),
    pill, quizMe, mute,
    S.endsAt ? h("span", { class: "pill clock", "aria-label": "Time left" })
      : S.i < S.list.length && !S.cards && S.mode !== "mastery" && S.mode !== "mixed" ? h("button", { class: "pill clock", title: TIMER_HIDDEN ? "Show the time" : "Time so far. Click to hide it (it's still shown at the end).", onclick: async () => { TIMER_HIDDEN = !TIMER_HIDDEN; await chrome.storage.local.set({ timerHidden: TIMER_HIDDEN }); drawClock(); } }) : null,
    h("span", { class: "pill rn-count", title: again ? "A question you missed or revealed, back in different words" : "" }, again ? "Again" : `${Math.min(at, total)} / ${total}`));
}
function speaker(off) {
  const el = h("span", { class: "icon", "aria-hidden": "true" });
  el.innerHTML = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5v5h3.2L12 18.5v-13L7.2 9.5z" fill="currentColor" fill-opacity=".14"/>${off ? '<path d="M16 9.5l5 5M21 9.5l-5 5"/>' : '<path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.2 6.6a7.6 7.6 0 0 1 0 10.8"/>'}</svg>`;
  return el;
}
// The check that draws itself beside "Correct".
export function drawnCheck() {
  const el = h("span", { class: "fx-check", "aria-hidden": "true" });
  el.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5" stroke-width="1.8" opacity=".35"/><path d="M7.5 12.4l3.1 3.1 5.9-6.4"/></svg>';
  return el;
}

function confirmClose() {
  if (S.browse) return close();
  if (S.results.length && S.i < S.list.length && !confirm("End this session? Answers so far are saved.")) return;
  if (S.results.length && S.i < S.list.length) return finish();
  close();
}

function draw() {
  const box = $("#runner");
  box.replaceChildren();
  if (S.i >= S.list.length) return summary(box);
  const q = cur();
  const bar = h("div", { class: "rn-bar" }, h("i", { style: `width:${(S.i / S.list.length) * 100}%` }));
  const body = h("div", { class: "rn-body", role: "group", "aria-label": `Question ${S.i + 1}` });
  if (S.shownFor !== S.i) { S.shownFor = S.i; S.shownAt = Date.now(); }
  const unitWord = CHECKLISTS[q.lectureKey]?.unit === "cell" ? "cell" : "slide";
  const label = q.v === 2 || q.src === "terms" || q.src === "rules"
    ? [q.lectureTitle, q.slide ? `${unitWord} ${q.slide}` : q.time ? `at ${q.time}` : ""].filter(Boolean).join(" · ")
    : [q.topic, q.lectureTitle && q.lectureTitle !== q.topic ? q.lectureTitle : ""].filter(Boolean).join(" · ");
  body.append(h("div", { class: "rn-topic" }, lectureLink(q, label)));

  if (q.v === 2) {
    drawV2(body, q, { ui: S.ui, exam: S.exam, inst: q._inst, setup: q._setup, last: S.i + 1 >= S.list.length, fx: S.fx, fade: q._fade || 0,
      grade: (g, extra) => record(g, extra), next, redraw: draw, markHelp: () => { S.help[q.id] = true; },
      reveal: S.exam || S.mode === "testout" ? null : () => revealed(q) });
  } else if (q.type === "card" || S.cards) (S.browse ? drawBrowse : drawCard)(body, q);
  else {
    body.append(h("div", { class: "rn-q" }, rich(q.prompt)));
    if (q.type === "mcq") drawMcq(body, q);
    else if (q.type === "tf") drawTf(body, q);
    else drawShort(body, q);
  }
  if (S.fx === "right") body.classList.add("fx-right");
  box.append(header(), bar, body);
  // a spark from the answer up to the streak pill
  const pillEl = box.querySelector(".streak-pill");
  if (S.fx === "right" && pillEl) {
    const r = pillEl.getBoundingClientRect(), from = (box.querySelector(".rn-fb") || body).getBoundingClientRect();
    const sp = h("span", { class: "streak-spark", "aria-hidden": "true", style: `left:${r.left + 4}px;top:${r.top + 4}px;--dx:${Math.round(from.left + 30 - r.left)}px;--dy:${Math.round(Math.min(from.top, innerHeight - 80) - r.top)}px` }, star(13));
    box.append(sp); sp.addEventListener("animationend", () => sp.remove());
  }
  if (S.lockNote) { stamp_(S.lockNote); }
  S.fx = null;
  drawClock();
  (box.querySelector("[data-autofocus]") || box.querySelector(".rn-opt, textarea, .btn"))?.focus();
}
// "Locked in": shown under the feedback when an answer just locked ideas in.
function stamp_(n) {
  const fb = $("#runner .rn-fb");
  if (!fb || fb.querySelector(".lock-stamp")) return;
  fb.append(h("div", { class: "lock-stamp", role: "status" }, star(15), n > 1 ? `${n} ideas locked in` : "Locked in"));
}
// "Reveal answer": shows it (with the explanation and the slide); the question doesn't count, and comes back later in
// this round, in different words when there's another version.
function revealed(q) {
  S.shown.add(q.id);
  requeue(q);
}
function requeue(q) {
  const item = q.items?.[0] || q.group || q.id;
  if (S.retried.has(item)) return;
  S.retried.add(item);
  const inList = (v) => S.list.some((x) => x.id === v.id);
  const sameItem = S.versions.filter((v) => v.id !== q.id && !inList(v) && (v.items?.[0] || v.group || v.id) === item);
  const otherQ = sameItem.filter((v) => (v.group || v.id) !== (q.group || q.id));
  const pick = (l) => [...l].sort((a, b) => (a.seen || 0) - (b.seen || 0))[0];
  const { _order, _setup, _inst, _fade, ...plain } = q;
  const again = pick(otherQ) || pick(sameItem) || plain;
  // Not straight after: a couple of questions later, so it isn't answered from short-term memory.
  const at = Math.min(S.list.length, S.i + 3);
  S.list.splice(at, 0, { ...prep({ ...again, _retry: true }), _fade: fadeFor(again) });
}

function feedback(body, ok, q, extra = null) {
  body.append(h("div", { class: "rn-fb " + (ok === "shown" ? "shown" : ok === true ? "good" : ok === "partial" ? "part" : "bad"), role: "status" },
    h("b", {}, ok === true ? drawnCheck() : null, ok === "shown" ? "Here's the answer" : ok === true ? "Correct" : ok === "partial" ? "Partly right" : "Not quite"),
    ok === "shown" ? h("small", { class: "shown-note" }, "This one doesn't count. It comes back later in this round.") : null,
    extra, q.explanation ? h("div", {}, rich(q.explanation)) : null));
  body.append(h("button", { class: "btn block", "data-autofocus": true, onclick: next }, S.i + 1 < S.list.length ? "Next" : "See results", h("kbd", {}, "Enter")));
}

function drawMcq(body, q) {
  const opts = displayOptions(q);
  const list = h("div", { class: "rn-opts" });
  opts.forEach((o, n) => {
    let cls = "rn-opt";
    if (S.revealed) {
      if (o.orig === correctIndex(q)) cls += " right";
      else if (o.orig === S.picked) cls += " wrong";
    } else if (S.exam && o.orig === S.picked) cls += " chosen";
    list.append(h("button", { class: cls, disabled: S.revealed, onclick: () => answerMcq(o.orig) }, h("span", { class: "key" }, LETTERS[n]), h("span", {}, rich(o.text))));
  });
  body.append(list);
  if (S.revealed) {
    const ok = S.shownNow ? "shown" : S.picked === correctIndex(q);
    feedback(body, ok, q, ok === true ? null : h("div", {}, "Answer: ", h("b", {}, rich(q.options[correctIndex(q)]))));
  } else body.append(h("div", { class: "hint" }, "Press A–", LETTERS[opts.length - 1], " or 1–", String(opts.length)), revealBtn(q));
}
function answerMcq(orig) {
  const q = cur();
  S.picked = orig;
  record(orig === correctIndex(q) ? "right" : "wrong", { given: q.options[orig] });
  if (S.exam) return next();
  S.revealed = true; draw();
}

function drawTf(body, q) {
  const row = h("div", { class: "rn-opts two" });
  [[true, "True", "T"], [false, "False", "F"]].forEach(([v, l, k]) => {
    let cls = "rn-opt";
    if (S.revealed) { if (v === q.answer) cls += " right"; else if (v === S.picked) cls += " wrong"; }
    row.append(h("button", { class: cls, disabled: S.revealed, onclick: () => answerTf(v) }, h("span", { class: "key" }, k), h("span", {}, l)));
  });
  body.append(row);
  if (S.revealed) feedback(body, S.shownNow ? "shown" : S.picked === q.answer, q, S.picked === q.answer ? null : h("div", {}, `It's ${q.answer ? "true" : "false"}.`));
  else body.append(revealBtn(q));
}
// Older questions: the same "Reveal answer".
function revealBtn(q) {
  if (S.exam || S.cards) return null;
  return h("button", { class: "reveal-btn", title: "See the answer and why. This question won't count; it comes back later in this round.", onclick: () => { S.shownNow = true; S.revealed = true; S.picked = null; revealed(q); draw(); } }, "Reveal answer");
}
function answerTf(v) {
  const q = cur();
  S.picked = v;
  record(v === q.answer ? "right" : "wrong", { given: v ? "True" : "False" });
  if (S.exam) return next();
  S.revealed = true; draw();
}

function drawShort(body, q) {
  if (!S.revealed) {
    const ta = h("textarea", { rows: 4, placeholder: "Type your answer (or answer in your head)…", "aria-label": "Your answer", oninput: (e) => (S.typed = e.target.value) });
    ta.value = S.typed;
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); reveal(); } });
    body.append(ta, h("button", { class: "btn block", onclick: reveal }, S.exam ? "Next" : "Check", h("kbd", {}, "Ctrl+Enter")));
    return;
  }
  const sug = suggestShort(S.typed, q.answer);
  body.append(h("div", { class: "rn-model" }, h("div", { class: "meta" }, "Model answer"), h("div", {}, rich(q.answer)), q.explanation ? h("div", { class: "meta", style: "margin-top:6px" }, rich(q.explanation)) : null));
  if (S.typed.trim()) body.append(h("div", { class: "rn-yours" }, h("div", { class: "meta" }, "Yours"), S.typed));
  body.append(h("div", { class: "field" }, "How did you do?"), selfGrade(sug));
}
function reveal() {
  if (S.exam) { S.pendingShort = true; record(null, { given: S.typed }); return next(); }
  S.revealed = true; draw();
}
function selfGrade(suggest) {
  return h("div", { class: "rn-grade" },
    [["wrong", "Missed it", "1"], ["partial", "Partly", "2"], ["right", "Got it", "3"]].map(([g, l, k]) =>
      h("button", { class: "btn small " + (g === "right" ? "" : "secondary") + (suggest === g ? " suggest" : ""), "data-autofocus": (suggest ? suggest === g : g === "right") || null, onclick: () => { record(g); next(); } }, l, h("kbd", {}, k))));
}

const cardSides = (q) => ({ front: q.term ? q.term : q.prompt, back: q.type === "mcq" ? q.options[q.answer] : q.type === "tf" ? (q.answer ? "True" : "False") : q.answer });
// A card that really flips. Both faces are in the page; the back is hidden from screen readers until it's shown.
function flipCard(q, flipped, onFlip) {
  const { front, back } = cardSides(q);
  const kind = q.src === "rules" ? "Rule" : q.src === "terms" ? "Key term" : "";
  const f = h("span", { class: "rn-face front" }, kind ? h("small", { class: "rn-kind" }, kind) : null, h("span", { class: "rn-card-front" }, rich(front)), h("small", { class: "hint" }, "Tap or press Space to flip"));
  const b = h("span", { class: "rn-face back" }, kind ? h("small", { class: "rn-kind" }, q.src === "rules" ? "The rule" : "Meaning") : null,
    h("small", { class: "rn-asked" }, rich(front)), h("span", { class: "rn-card-back" }, rich(back)), q.explanation ? h("small", { class: "meta" }, rich(q.explanation)) : null);
  const card = h("button", { class: "rn-flip" + (q.src === "rules" ? " rule" : ""), onclick: () => { if (card._skip) { card._skip = false; return; } onFlip(card); } }, h("span", { class: "rn-flip-in" }, f, b));
  // The card turns in place (the page isn't redrawn), so the flip is seen.
  card.show = (on) => {
    card.classList.toggle("flipped", on);
    f.setAttribute("aria-hidden", String(on)); b.setAttribute("aria-hidden", String(!on));
    card.setAttribute("aria-label", on ? "Showing the answer. Press to see the front" : "Press to flip the card");
  };
  card.show(flipped);
  return card;
}
// Quiz me: flip, then say whether you knew it (this is what moves a card's review schedule).
function drawCard(body, q) {
  const grade = () => body.append(h("div", { class: "field" }, "Did you know it?"), selfGrade(null));
  body.append(flipCard(q, S.revealed, (card) => { if (S.revealed) return; S.revealed = true; card.show(true); grade(); body.querySelector(".rn-grade [data-autofocus]")?.focus(); }));
  if (S.revealed) grade();
}
// Browse: flip either way, go back and forth, no grading and nothing recorded.
function drawBrowse(body, q) {
  const go = (d) => { const to = S.i + d; if (to < 0) return; S.i = to; S.flipped = false; S.slide = d < 0 ? "back" : "fwd"; draw(); };
  const card = flipCard(q, S.flipped, (c) => { S.flipped = !S.flipped; c.show(S.flipped); });
  if (S.slide) { card.classList.add("in-" + S.slide); S.slide = null; }
  // swipe left / right
  let x0 = null;
  card.addEventListener("pointerdown", (e) => { x0 = e.clientX; });
  card.addEventListener("pointerup", (e) => { if (x0 == null) return; const dx = e.clientX - x0; x0 = null; if (Math.abs(dx) > 60) { card._skip = true; go(dx < 0 ? 1 : -1); } });
  body.append(card,
    h("div", { class: "rn-browse" },
      h("button", { class: "btn secondary", disabled: S.i === 0, "aria-label": "Previous card", onclick: () => go(-1) }, "←"),
      h("button", { class: "btn grow", "data-autofocus": true, onclick: () => go(1) }, S.i + 1 < S.list.length ? "Next" : "Done", h("kbd", {}, "→"))),
    S.sheet ? h("button", { class: "linkish rn-sheet-link", onclick: S.sheet }, "See them all on one page (review sheet)") : null);
}

function record(grade, extra = {}) {
  const q = cur();
  stamp(q);
  const res = { id: q.id, grade, topic: q.topic, prompt: q.prompt, ...extra };
  const at = S.results.findIndex((r) => r.id === q.id);
  if (at >= 0) S.results[at] = res; else S.results.push(res);
  if (grade && !S.exam && !S.cards) cheer(grade);
  if (grade && S.demo) return; // the sample quiz: nothing is saved
  if (grade) {
    const updated = schedule(q, grade);
    S.list[S.i] = { ...updated, _order: q._order, _setup: q._setup, _inst: q._inst };
    const { _order, _setup, _inst, ...save } = updated;
    putQuestions([save]).catch(() => {});
    if (q.v === 2) afterV2(q, grade);
  }
}

// A right answer: the run grows, the tick climbs a note, the pill brightens. A miss: no sound; the pill dims a step
// (and only goes away after three misses in a row).
function cheer(grade) {
  if (grade === "right") {
    S.run++; S.streak++; if (S.dim > 0) S.dim--;
    S.best = Math.max(S.best || 0, S.run);
    S.fx = "right";
    sound.tick(S.run);
    if (sound.soundNow()) sound.firstSoundHint(toast).catch(() => {});
  } else {
    S.run = 0; S.dim++;
    if (S.dim >= 3) { S.streak = 0; S.dim = 0; }
  }
}
const ruleOf = (courseId) => (state.settings.masteryLevel || {})[courseId] || "solid";

// Lecture mastery: per-item history, and a missed question comes back later in the session in different words.
async function afterV2(q, grade) {
  if (q.items?.length && q.lectureKey) {
    const { itemStats = {} } = await chrome.storage.local.get("itemStats");
    const rule = ruleOf(q.courseId), was = q.items.map((id) => itemLevel(itemStats[q.lectureKey]?.[id], rule));
    itemStats[q.lectureKey] = recordItems(itemStats[q.lectureKey], q.items, { qid: q.id, ok: grade === "right", help: !!S?.help[q.id], lv: q.level || null });
    await chrome.storage.local.set({ itemStats });
    // What this answer earned: Practiced (first time right) or Locked in (right again on a later day).
    let locked = 0;
    q.items.forEach((id, i) => {
      const now = itemLevel(itemStats[q.lectureKey][id], rule), k = `${q.lectureKey}|${id}`;
      if (now === "mastered" && was[i] !== "mastered") { S?.gain.locked.add(k); locked++; }
      else if (now === "learning" && (was[i] === "new" || was[i] === "review")) S?.gain.practiced.add(k);
    });
    if (locked && S && cur()?.id === q.id) { S.lockNote = locked; stamp_(locked); }
  }
  // Learning: one question per item. Missed, or answered after a hint or opening the lecture, gets one more
  // question on the same item in different words (another question on it if there is one, else another version).
  if (S?.mode === "mastery" && (grade !== "right" || S.help[q.id])) requeue(q);
}

// The "Lecture 12 · slide 4" line on every question opens the lecture right there (in assessments too).
// Looking counts as help for that question, so mastery needs a later answer without looking. Never locks anything.
function lectureLink(q, label) {
  if (!label) return h("span", { class: "grow" });
  if (!q.lectureKey || (!q.slide && !q.time && !q.items?.length)) return h("span", { class: "grow" }, label);
  const tip = `Open ${q.lectureTitle || "the lecture"}${q.slide ? ` at ${CHECKLISTS[q.lectureKey]?.unit === "cell" ? "cell" : "slide"} ${q.slide}` : q.time ? ` at ${q.time}` : ""}, where this is explained. Looking is fine; this question just won't count toward mastery this time.`;
  return h("button", { class: "grow lec-link", title: tip, "aria-label": tip, onclick: () => { S.help[q.id] = true; openLecture(q); } }, icon("book", 13), " ", label);
}

// The library key of a lecture ("course:F:file"), from its checklist, the question, or the course's lecture list.
async function docKeyFor(q) {
  const cl = CHECKLISTS[q.lectureKey];
  if (cl?.lecture?.docKey) return cl.lecture.docKey;
  if (q.docKey) return q.docKey;
  if (/:(F|P|V|J):/.test(q.lectureKey)) return q.lectureKey;
  try { const l = (await lecturesFor(q.courseId)).find((x) => x.key === q.lectureKey); if (l?.doc_key) return l.doc_key; } catch { /* offline */ }
  return null;
}
export async function openLecture(q, page = null) {
  const cl = CHECKLISTS[q.lectureKey];
  const items = cl ? allItems(cl.cl).filter((it) => q.items?.includes(it.id)) : [];
  const slide = page || q.slide || items.flatMap((it) => it.slides || [])[0] || 1;
  const key = await docKeyFor(q);
  if (!key) return toast("CampusPilot can't find this lecture right now. Open it from the Lectures tab.", { error: true });
  const note = items.map((it) => it.text).join(" · ").slice(0, 400);
  // If this lecture is already open in a CampusPilot tab, jump that tab to the slide instead of opening another.
  const tabId = await new Promise((resolve) => {
    const ch = new BroadcastChannel("studypilot-viewer");
    const t = setTimeout(() => { ch.close(); resolve(null); }, 350);
    ch.onmessage = (e) => { if (e.data?.type === "here" && e.data.key === key) { clearTimeout(t); ch.close(); resolve(e.data.tabId); } };
    ch.postMessage({ type: "goto", key, page: slide, time: q.time || "", note });
  });
  if (tabId != null) {
    const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
    if (tab) { chrome.windows?.update(tab.windowId, { focused: true }).catch(() => {}); return; }
  }
  const params = new URLSearchParams({ key, page: slide });
  if (q.time) params.set("time", q.time);
  if (note) params.set("note", note);
  chrome.tabs.create({ url: chrome.runtime.getURL(`viewer/slide.html?${params}`), active: true });
}

function next() {
  S.i++; S.picked = null; S.revealed = false; S.typed = ""; S.pendingShort = false; S.ui = {}; S.shownNow = false; S.lockNote = 0; S.flipped = false;
  draw();
}

// Exam mode grades short answers at the end.
function gradeLater(box) {
  const open = S.results.filter((r) => r.grade == null);
  if (!open.length) return false;
  const r = open[0];
  const q = S.list.find((x) => x.id === r.id);
  if (q.v === 2) {
    const body = h("div", { class: "rn-body" }, h("div", { class: "rn-topic" }, `Check your written answers (${S.results.length - open.length + 1} of ${S.results.length})`));
    gradeExplainLater(body, q, r, (g) => {
      r.grade = g;
      const updated = schedule(q, g); const { _order, _setup, _inst, ...save } = updated; putQuestions([save]).catch(() => {});
      afterV2(q, g); draw();
    }, q._inst);
    box.append(header(), body);
    return true;
  }
  box.append(header(), h("div", { class: "rn-body" },
    h("div", { class: "rn-topic" }, `Check your written answers (${S.results.length - open.length + 1} of ${S.results.length})`),
    h("div", { class: "rn-q" }, rich(q.prompt)),
    h("div", { class: "rn-model" }, h("div", { class: "meta" }, "Model answer"), rich(q.answer)),
    r.given?.trim() ? h("div", { class: "rn-yours" }, h("div", { class: "meta" }, "Yours"), r.given) : h("div", { class: "meta" }, "(No answer typed)"),
    h("div", { class: "field" }, "How did you do?"),
    h("div", { class: "rn-grade" }, [["wrong", "Missed it"], ["partial", "Partly"], ["right", "Got it"]].map(([g, l]) =>
      h("button", { class: "btn small " + (g === "right" ? "" : "secondary"), onclick: () => {
        r.grade = g;
        const updated = schedule(q, g); const { _order, ...save } = updated; putQuestions([save]).catch(() => {});
        draw();
      } }, l)))));
  return true;
}

function finish() {
  if (S.timer) clearInterval(S.timer);
  S.i = S.list.length;
  draw();
}

function summary(box) {
  if (S.timer) { clearInterval(S.timer); S.timer = null; }
  if (S.browse) return browseEnd(box);
  if (gradeLater(box)) return;
  const graded = S.results.filter((r) => r.grade);
  const score = graded.reduce((a, r) => a + (r.grade === "right" ? 1 : r.grade === "partial" ? 0.5 : 0), 0);
  const pct = graded.length ? Math.round((score / graded.length) * 100) : 0;
  const byTopic = new Map();
  graded.forEach((r) => { const t = (S.pexam && S.list.find((q) => q.id === r.id)?.lectureTitle) || r.topic || "General"; if (!byTopic.has(t)) byTopic.set(t, []); byTopic.get(t).push(r); });
  const topicRows = [...byTopic].map(([t, list]) => {
    const p = list.reduce((a, r) => a + (r.grade === "right" ? 1 : r.grade === "partial" ? 0.5 : 0), 0) / list.length;
    return { t, p, n: list.length };
  }).sort((a, b) => a.p - b.p);
  const first = !S.saved;
  if (!S.saved && graded.length && !S.demo) {
    S.saved = true;
    const courseIds = [...new Set(S.list.map((q) => q.courseId))];
    saveSession({ at: Date.now(), courseId: courseIds[0], courseIds, mode: S.quizId ? "quiz" : S.mode, title: S.title, total: graded.length, score, topics: topicRows, ms: Date.now() - S.started, perQuestion: S.list.filter((q) => S.times[q.id] != null).map((q) => ({ id: q.id, ms: S.times[q.id], type: q.type })) }).catch(() => {});
    if (S.quizId && graded.length === S.list.length) recordAttempt(S.quizId, { score, total: graded.length }).catch(() => {});
  }
  const missed = S.list.filter((q) => S.results.find((r) => r.id === q.id && r.grade && r.grade !== "right"));
  const back = S.list.filter((q) => !q._retry && (S.shown.has(q.id) || missed.includes(q))); // coming back: missed or revealed
  const backV2 = back.filter((q) => q.v === 2 && q.lectureKey);
  if (!S.doneCalled) { S.doneCalled = true; S.onDone?.({ score: 0, results: S.results, help: S.help }); }
  const weak = weakTopics(S.list).slice(0, 3);
  // Time: total, average per question, and the ones that took much longer than usual (often the shaky ones).
  const total = (S.endedAt ||= Date.now()) - S.started;
  const timed = S.list.filter((q) => S.times[q.id] != null);
  const avg = timed.length ? timed.reduce((a, q) => a + S.times[q.id], 0) / timed.length : 0;
  const slow = timed.length >= 4 ? timed.filter((q) => S.times[q.id] > Math.max(2 * avg, avg + 30e3)).sort((a, b) => S.times[b.id] - S.times[a.id]).slice(0, 3) : [];
  const timeRows = timed.length ? [
    h("div", { class: "row" }, h("span", { class: "grow" }, "Total"), h("b", {}, mmss(total))),
    h("div", { class: "row" }, h("span", { class: "grow" }, "Average per question"), h("b", {}, mmss(avg))),
    slow.length ? h("div", { class: "meta", style: "margin-top:6px" }, "Took longest:") : null,
    slow.map((q) => h("div", { class: "topic-row" }, h("span", { class: "grow" }, rich((q.v === 2 ? filled(q.prompt, q._inst) : q.prompt || q.term || "").slice(0, 90))), h("small", {}, mmss(S.times[q.id]))))] : null;

  // ---- what you got out of it, first ----
  const learning = !S.exam && !S.cards; // rounds with feedback as you go: lead with the wins
  const nLocked = S.gain.locked.size, nPracticed = S.gain.practiced.size;
  const headline = S.cards ? `${plural(graded.length, "card")} checked` : `${score % 1 ? score.toFixed(1) : score} of ${graded.length} right`;
  const line = S.pexam ? (pct >= 85 ? "Exam-ready on these lectures." : pct >= 60 ? "Solid. The weak spots below are where the points are." : "This is what practice exams are for. Start with the weak spots below.") : !learning ? (pct >= 85 ? "Strong. These will come back later to stay fresh." : pct >= 60 ? "Good progress. Missed ones come back sooner." : "Missed questions come back in a few minutes and again tomorrow.")
    : S.mode === "mastery" ? (back.length ? `${doneLine()}. ${plural(back.length, "question")} ${back.length === 1 ? "comes" : "come"} back tomorrow.` : `${doneLine()}, and nothing missed.`)
    : back.length ? `${plural(back.length, "question")} ${back.length === 1 ? "comes" : "come"} back tomorrow.` : "Nothing missed.";
  const wins = learning ? h("div", { class: "rn-wins" },
    nLocked ? h("span", { class: "win locked" }, star(14), `${nLocked} locked in`) : null,
    nPracticed ? h("span", { class: "win practiced" }, icon("check", 14), `${nPracticed} practiced`) : null,
    (S.best || 0) >= 3 ? h("span", { class: "win" }, `${S.best} in a row`) : null,
    back.length ? h("span", { class: "win back" }, `${back.length} coming back`) : null) : null;
  const nextBox = h("div", { class: "rn-next" });
  if (learning && S.nextUp) {
    const up = S.nextUp;
    const drawNext = async (tries = 0) => {
      if (!S || !nextBox.isConnected && tries) return;
      const ready = await up.ready().catch(() => false);
      nextBox.replaceChildren(h("div", { class: "rn-next-card" }, h("div", { class: "grow" }, h("small", { class: "meta" }, up.kicker || "Next"), h("b", {}, up.title), h("small", { class: "meta" }, [up.label, up.minutes ? `about ${up.minutes} min` : ""].filter(Boolean).join(" · "))),
        ready ? h("button", { class: "btn", onclick: () => { const go = up.start; close(); go(); } }, up.button || "Start")
          : h("span", { class: "meta rn-writing" }, h("span", { class: "spin", "aria-hidden": "true" }), "Being written…")));
      if (!ready && tries < 40) setTimeout(() => drawNext(tries + 1), 6000);
    };
    drawNext();
  }
  const backList = backV2.length && (S.exam || learning) ? h("details", { class: "card rn-back", open: S.exam }, h("summary", {}, S.exam ? "Go back over these" : `Coming back tomorrow (${backV2.length})`),
    backV2.slice(0, 8).map((q) => {
      const slide = q.slide;
      return h("div", { class: "topic-row" }, h("span", { class: "grow" }, rich(filled(q.prompt, q._inst).slice(0, 110) + (q.prompt.length > 110 ? "…" : ""))),
        slide ? h("button", { class: "btn tiny soft", title: `Open ${q.lectureTitle} at slide ${slide}`, onclick: () => openLecture(q, slide) }, `Slide ${slide}`) : null);
    })) : null;
  const rateBox = h("div", {});
  box.append(header(), h("div", { class: "rn-body rn-sum" + (first ? " fx-sum" : "") },
    h("div", { class: "rn-score" }, h("span", { class: "ring", style: `--p:${pct}` }, h("b", {}, `${pct}%`)),
      h("div", {}, h("b", { class: "rn-headline" }, headline), h("div", { class: "meta" }, line))),
    wins,
    nextBox,
    S.extra ? S.extra({ results: S.results, pct, close }) : null,
    !learning && topicRows.length > (S.extra ? 3 : 1) ? h("div", { class: "card", style: "margin-top:12px" }, h("h3", {}, S.byLabel || "By topic"),
      topicRows.map((r) => h("div", { class: "topic-row" }, h("span", { class: "grow" }, r.t), h("span", { class: "meter" }, h("i", { style: `width:${Math.round(r.p * 100)}%` })), h("small", {}, `${Math.round(r.p * 100)}%`)))) : null,
    backList,
    learning && topicRows.length > 1 ? h("details", { class: "card rn-back" }, h("summary", {}, "By topic"),
      topicRows.map((r) => h("div", { class: "topic-row" }, h("span", { class: "grow" }, r.t), h("span", { class: "meter" }, h("i", { style: `width:${Math.round(r.p * 100)}%` })), h("small", {}, `${Math.round(r.p * 100)}%`)))) : null,
    timeRows ? (learning ? h("details", { class: "card rn-back" }, h("summary", {}, `Time · ${mmss(total)}`), timeRows) : h("div", { class: "card", style: "margin-top:12px" }, h("h3", {}, "Time"), timeRows)) : null,
    weak.length && !S.list.some((q) => q.v === 2) ? h("div", { class: "note" }, "Review next: ", weak.map((w) => w.topic).join(", ")) : null,
    rateBox,
    h("div", { class: "actions" },
      missed.length ? h("button", { class: "btn secondary", onclick: () => startSession(missed.map(({ _order, _setup, _inst, _retry, _fade, ...q }) => q), { mode: S.cards ? "cards" : "practice", title: `${S.title}: missed`, demo: S.demo, onClose: S.onClose }) }, "Redo missed") : null,
      S.quizId ? h("button", { class: "btn secondary", onclick: () => { const { quizId, title, list } = S; startSession(shuffled(list.map(({ _order, ...q }) => q)), { title, quizId }); } }, "Retake") : null,
      h("button", { class: learning && S.nextUp ? "btn secondary" : "btn", "data-autofocus": true, onclick: close }, "Done"))));
  if (first && learning && graded.length) {
    // the round's own sound: a fuller chime when the whole lecture is now locked in
    lectureLocked().then((all) => { if (!S) return; if (all) { sound.lockedIn(); $("#runner .rn-wins")?.prepend(h("span", { class: "win locked big" }, star(14), "Lecture locked in")); } else sound.partDone(); }).catch(() => {});
    if (!S.demo) rateAsk(rateBox, pct).catch(() => {});
  }
  box.querySelector("[data-autofocus]")?.focus();
}
// Is every idea of this round's lecture locked in now?
async function lectureLocked() {
  if (S.mode !== "mastery" || !S.gain.locked.size) return false;
  const key = S.list.find((q) => q.lectureKey)?.lectureKey, rec = CHECKLISTS[key];
  if (!rec) return false;
  const { itemStats = {} } = await chrome.storage.local.get("itemStats");
  const rule = ruleOf(rec.courseId);
  return allItems(rec.cl).every((it) => itemLevel(itemStats[key]?.[it.id], rule) === "mastered");
}
// After a good round (the third or later), once: would you rate CampusPilot? Never asked again, whatever the answer.
const RATE_URL = "https://chromewebstore.google.com/detail/fimfldjklciihkiipnncdgkbegkkcdim/reviews";
async function rateAsk(box, pct) {
  const { rateAsk: asked, roundsDone = 0 } = await chrome.storage.local.get(["rateAsk", "roundsDone"]);
  await chrome.storage.local.set({ roundsDone: roundsDone + 1 });
  if (asked || roundsDone + 1 < 3 || pct < 80) return;
  const answer = async (a) => { await chrome.storage.local.set({ rateAsk: { at: Date.now(), answer: a } }); box.replaceChildren(); };
  await chrome.storage.local.set({ rateAsk: { at: Date.now(), answer: "shown" } });
  box.replaceChildren(h("div", { class: "card rate-ask" }, h("b", {}, "Is CampusPilot helping?"),
    h("p", { class: "muted" }, "A rating helps other students find it. It takes a few seconds."),
    h("div", { class: "actions" }, h("a", { class: "btn small", href: RATE_URL, target: "_blank", rel: "noopener", onclick: () => answer("rate") }, "Rate it"),
      h("button", { class: "btn small soft", onclick: () => answer("no") }, "Not now"))));
}
// The end of a browse through the cards: nothing was graded, so there's no score.
function browseEnd(box) {
  box.append(header(), h("div", { class: "rn-body rn-sum" },
    h("div", { class: "rn-score" }, h("span", { class: "icon big-cards" }, icon("cards", 34)),
      h("div", {}, h("b", { class: "rn-headline" }, `That's all ${S.list.length}`), h("div", { class: "meta" }, "Flipping through doesn't change what comes back for review. To check what you know, turn on Quiz me."))),
    h("div", { class: "actions" },
      h("button", { class: "btn secondary", onclick: () => { S.i = 0; S.flipped = false; draw(); } }, "Again"),
      h("button", { class: "btn secondary", onclick: () => { S.browse = false; S.i = 0; S.revealed = false; S.results = []; S.list = shuffled(S.list); draw(); } }, "Quiz me"),
      h("button", { class: "btn", "data-autofocus": true, onclick: close }, "Done")),
    S.sheet ? h("button", { class: "linkish rn-sheet-link", onclick: S.sheet }, "See them all on one page (review sheet)") : null));
  box.querySelector("[data-autofocus]")?.focus();
}

// Keyboard: A–F / 1–6 pick, T/F, Space flips a card, Enter goes on, 1/2/3 grade, Esc closes.
document.addEventListener("keydown", (e) => {
  if (!S || $("#runner").hidden) return;
  if (e.key === "Escape") { e.preventDefault(); return confirmClose(); }
  if (e.target.tagName === "TEXTAREA" && !(e.key === "Enter" && (e.ctrlKey || e.metaKey))) return;
  if (S.i >= S.list.length) return;
  const q = cur();
  if (q.v === 2) return keyV2(e, q, S.ui);
  const k = e.key.toLowerCase();
  if (!S.browse && (S.revealed || (q.type === "short" && S.revealed))) {
    if (k === "enter" && !e.target.closest?.(".rn-grade") && $("#runner .rn-fb")) { e.preventDefault(); return next(); }
    if ($("#runner .rn-grade") && ["1", "2", "3"].includes(k)) { e.preventDefault(); record(["wrong", "partial", "right"][Number(k) - 1]); return next(); }
    return;
  }
  if (S.browse) {
    if (k === " " || (k === "enter" && !e.target.closest?.(".rn-browse, .rn-head"))) { e.preventDefault(); $("#runner .rn-flip")?.click(); }
    else if (k === "arrowright") { e.preventDefault(); S.i++; S.flipped = false; S.slide = "fwd"; draw(); }
    else if (k === "arrowleft" && S.i > 0) { e.preventDefault(); S.i--; S.flipped = false; S.slide = "back"; draw(); }
    return;
  }
  if (q.type === "card" || S.cards) { if ((k === " " || k === "enter") && !e.target.closest?.(".rn-head")) { e.preventDefault(); $("#runner .rn-flip")?.click(); } return; }
  if (q.type === "mcq") {
    const opts = displayOptions(q);
    let n = LETTERS.toLowerCase().indexOf(k);
    if (n < 0 && /^[1-6]$/.test(k)) n = Number(k) - 1;
    if (n >= 0 && n < opts.length) { e.preventDefault(); answerMcq(opts[n].orig); }
  } else if (q.type === "tf") {
    if (k === "t" || k === "1") answerTf(true);
    if (k === "f" || k === "2") answerTf(false);
  }
});

export const sessionTitle = (scope) => scope.title || (scope.courseId ? courseName(scope.courseId) : "Practice");
export { accuracy };
