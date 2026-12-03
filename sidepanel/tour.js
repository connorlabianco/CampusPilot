// The first-run tour: a few click-through cards, each pointing at the part of the panel it explains.
// Shown once after a fresh install (when Canvas is connected); Settings has a small "Show the tour" link to see it again.
import { h, state, go, saveSettings } from "./core.js";
import { icon, star } from "../lib/icons.js";
import { featuresSummary } from "./features.js";

// ---------- small pictures of the real parts (not clickable), so every student sees the same thing ----------
const setDemo = () => h("div", { class: "card" },
  h("b", {}, "Lecture 7: Designing Experiments"),
  h("div", { class: "set-prog", style: "margin-top:6px" }, h("div", { class: "set-prog-top" }, h("b", { class: "locked-count" }, star(), "5 of 15 locked in"), h("span", { class: "meta" }, "4 practiced")),
    h("div", { class: "set-bar" }, h("i", { class: "done", style: "width:33%" }), h("i", { class: "going", style: "width:27%" }))),
  h("div", { class: "set-modes" },
    h("span", { class: "mode-btn primary" }, icon("play", 20), h("b", {}, "Learn"), h("small", {}, "Part 2 of 4 · about 10 min")),
    h("span", { class: "mode-btn" }, icon("cards", 20), h("b", {}, "Flashcards"), h("small", {}, "Key terms and rules")),
    h("span", { class: "mode-btn" }, icon("timer", 20), h("b", {}, "Test"), h("small", {}, "15 questions"))));
const kindsDemo = () => h("div", { class: "card tight lec-top" }, h("div", { class: "kind-chips" },
  h("span", { class: "kind-chip on" }, "Priority", h("small", {}, "12")), h("span", { class: "kind-chip" }, "Additional", h("small", {}, "4")), h("span", { class: "kind-chip on" }, "Practice exams", h("small", {}, "2")),
  h("span", { class: "kind-chip" }, "Homework", h("small", {}, "5")), h("span", { class: "kind-chip" }, "Other", h("small", {}, "9"))));
const canvasDemo = () => h("div", { class: "card" }, h("b", {}, "Due soon"), h("div", { class: "meta", style: "margin:2px 0 8px" }, "On your Canvas dashboard"),
  h("div", { class: "row" }, h("span", { class: "dot", style: "background:#4aa3df" }), h("span", { class: "grow" }, "Lab report 4"), h("small", { class: "muted" }, "Today 11:59pm")),
  h("div", { class: "row", style: "margin-top:4px" }, h("span", { class: "dot", style: "background:#8e44ad" }), h("span", { class: "grow" }, "Homework 10"), h("small", { class: "muted" }, "Tomorrow")));
// ---------- a sample quiz, in the real quiz screen (nothing is saved) ----------
const SAMPLE = [
  { id: "tour-1", type: "mcq", topic: "Sample quiz · how CampusPilot works", prompt: "You miss a question in CampusPilot. What happens next?",
    options: ["It comes back later, right before you'd forget it", "It's deleted", "Your grade in Canvas goes down", "Nothing"], answer: 0,
    explanation: "Missed questions come back as reviews. Ones you get right come back less and less often." },
  { id: "tour-2", type: "tf", topic: "Sample quiz · how CampusPilot works", prompt: "CampusPilot can change things in your Canvas courses.", answer: false,
    explanation: "It only reads Canvas. It never submits, edits, or opens quizzes there." },
  { id: "tour-3", type: "short", topic: "Sample quiz · how CampusPilot works", prompt: "Where do your quiz questions come from?",
    answer: "They're curated from your own lecture slides, pages and recordings.",
    explanation: "In real quizzes the line above each question names the lecture and slide; click it (or “Stuck?”) to open the lecture right there. Short answers: type yours (or answer in your head), then grade yourself." },
];
async function sampleQuiz(resume) {
  const { startSession } = await import("./runner.js");
  startSession(SAMPLE, { title: "Sample quiz", demo: true, onClose: resume });
}

const byText = (sel, re) => [...document.querySelectorAll(sel)].find((el) => re.test(el.textContent || "") && el.offsetParent);
const byId = (id) => () => document.getElementById(id);
const card = (sel, re) => () => { const hd = byText(sel, re); return hd?.closest(".card") || hd || null; };
const settingsGroup = (name) => () => byText("#settings details.group > summary", new RegExp(`^\\s*${name}`));
// The first course, for the steps inside a course.
const firstCourse = () => (state.snapshot?.courses || []).find((c) => !(state.settings.hiddenCourses || []).includes(c.id))?.id ?? null;

// Steps, in parts. `tab` goes there first; `course` opens the first course on that course tab; `target` is what's
// highlighted (an element, or a list of them); `demo` is a small, inert picture of the real thing.
const STEPS = [
  { part: "Start", title: "What CampusPilot does", demo: featuresSummary, text: "CampusPilot reads your Canvas courses (it never changes anything there) and turns every lecture into practice, plans your week, and keeps track of what's due. Here's the quick tour; it takes about two minutes." },

  { part: "Home", tab: "today", target: () => document.querySelector("#today .hello-block"), title: "Home", text: "One line says what's due this week and when your next exam is. Below it: Study now, what's due next (new and moved items are marked), and a countdown when an exam is close." },
  { part: "Home", tab: "today", target: () => document.querySelector("#today .study-now-card"), title: "Study now", text: "One button for about 10 minutes of the right practice: reviews that are due first, then your next round. Today's study plan sits right under it." },
  { part: "Home", tab: "today", target: () => document.querySelector("#today .plan-setup, #today .plan-block"), title: "Your study times", text: "Set the times you're free to study once, and CampusPilot fits everything due into them, every day. Tap a time to change it; the plan re-fits itself." },
  { part: "Home", target: byId("focusBtn"), title: "Focus timer", text: "Focus for a set time, then a short break. It keeps running with the panel closed and chimes at each break." },

  { part: "Courses", tab: "courses", course: false, target: () => [byText("#courses .linkish", /^Export courses/), byText("#courses .linkish", /^Edit$/)].filter(Boolean), title: "Your courses", text: "Every course with its grade and what's due. Edit hides courses that aren't classes." },
  { part: "Courses", course: "lectures", target: () => document.querySelector("#courses .lec-top"), demo: kindsDemo, title: "What a course lists", text: "Lectures come first. Priority is the core lectures; those are curated for you automatically. Extra material, practice exams, homework and everything else are one tap away." },
  { part: "Courses", course: "lectures", target: () => document.querySelector("#courses .lec"), title: "Each lecture", text: "Tap a lecture to study it. If something is in the wrong place, its ⋯ menu has Move to." },
  { part: "Courses", course: "lectures", title: "Every lecture has its own practice", demo: setDemo, text: "Learn (short parts of about 10 minutes), Flashcards and Test. An idea you get right is Practiced; right again on a later day and it's Locked in." },
  { part: "Courses", course: "lectures", title: "How questions work", action: { label: "Try a sample quiz", run: sampleQuiz }, text: "Pick an answer and you see right away whether it's right, and why. Stuck? opens the slide that explains it. Missed ones come back later." },
  { part: "Courses", course: "grades", target: () => document.querySelector("#courses .ledger-frame") || byText("#courses .subtabs button", /^Grades/), title: "Grades", text: "Your grade with each category's weight, and a what-if calculator." },

  { part: "Study", tab: "practice", target: () => byId("tab-practice")(), title: "Study", text: "Study now, the lectures you're working on, and exam prep. Customize at the bottom chooses what else shows." },

  { part: "On Canvas", title: "On Canvas itself", demo: canvasDemo, text: "A due-soon list on the dashboard, recent announcements and grades, Practice buttons on lecture pages, and your plan on Canvas's calendar. Turn any of them off in Settings › Advanced." },
  { part: "Find anything", target: () => [byId("searchBtn")(), byId("helpBtn")()].filter(Boolean), title: "Search and “?”", text: "Search looks inside every slide, recording, assignment and announcement, and finds any feature by name. “?” shows or hides the short explanations." },
  { part: "Find anything", tab: "settings", target: byId("setSearch"), title: "Settings", text: "Type here to find any setting. Usage shows how much of today's curating is used." },

  { part: "Done", tab: "today", title: "You're set", text: "Your lectures are being curated now. Press Study now whenever you have 10 minutes. See this tour again any time: Settings, at the bottom.", done: true },
];
export const TOUR_STEPS = STEPS.map((s) => s.title);

let el = null;
export function startTour(at = 0) {
  endTour(false);
  const prevTab = state.tab;
  let i = Math.max(0, Math.min(STEPS.length - 1, at));
  let seq = 0, follow = 0, target = null;
  el = h("div", { class: "tour", role: "dialog", "aria-modal": "true", "aria-label": "CampusPilot tour" });
  const hole = h("div", { class: "tour-hole", "aria-hidden": "true" });
  const box = h("div", { class: "tour-card", tabindex: "-1" });
  el.append(hole, box);
  document.body.append(el);
  const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const targetsOf = (st) => { const got = st.target?.(); return (Array.isArray(got) ? got : [got]).filter((x) => x && x.isConnected && x.getClientRects().length); };
  const rectOf = (els) => {
    const rs = els.map((x) => x.getBoundingClientRect());
    const r = { left: Math.min(...rs.map((x) => x.left)), top: Math.min(...rs.map((x) => x.top)), right: Math.max(...rs.map((x) => x.right)), bottom: Math.max(...rs.map((x) => x.bottom)) };
    // only the part that's on screen (a tall card is highlighted where you can see it)
    r.top = Math.max(r.top, 4); r.bottom = Math.min(r.bottom, window.innerHeight - 4);
    return r;
  };
  // Puts the highlight and the card where the target is now. Runs every frame while a step is up, so they stay
  // on it while the page settles, scrolls or resizes (no lag behind).
  let last = "";
  let cur = null;
  const place = () => {
    // the page redrew (new data, a sync): point at the new copy of the same thing
    if (cur && (!target?.length || target.some((x) => !x.isConnected))) { const now = targetsOf(cur); if (now.length) { target = now; last = ""; } }
    if (!target?.length || target.some((x) => !x.isConnected)) return;
    const r = rectOf(target), pad = 6;
    const key = [r.left, r.top, r.right, r.bottom, box.offsetHeight].map(Math.round).join(",");
    if (key === last) return;
    last = key;
    Object.assign(hole.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.right - r.left + pad * 2}px`, height: `${Math.max(0, r.bottom - r.top) + pad * 2}px` });
    const need = box.offsetHeight + 14, below = window.innerHeight - r.bottom - 14, above = r.top - 14;
    if (below >= need || below >= above) { box.style.top = `${Math.min(r.bottom + 14, Math.max(12, window.innerHeight - need))}px`; box.style.bottom = ""; }
    else { box.style.bottom = `${Math.min(window.innerHeight - r.top + 14, Math.max(12, window.innerHeight - need))}px`; box.style.top = ""; }
  };
  const loop = () => { if (!el) return; place(); follow = requestAnimationFrame(loop); };

  const show = async () => {
    const my = ++seq;
    const st = STEPS[i];
    cur = null;
    cancelAnimationFrame(follow);
    el.classList.add("moving"); // hide the old highlight while the next page draws
    // go where the step is
    if (st.course !== undefined) {
      const want = st.course === false ? { course: null } : { course: firstCourse(), courseSub: st.course };
      if (state.tab !== "courses" || state.course !== want.course || (st.course && state.courseSub !== st.course)) go("courses", want);
    } else if (st.tab && state.tab !== st.tab) go(st.tab);
    // wait for what it points at (the page draws in a moment), then for it to stop moving
    let els = [];
    if (st.target) {
      const until = performance.now() + 1200;
      let prev = "", same = 0;
      while (performance.now() < until) {
        await frame();
        if (my !== seq) return;
        els = targetsOf(st);
        if (!els.length) { same = 0; continue; }
        const r = rectOf(els), k = [r.left, r.top, r.right, r.bottom].map(Math.round).join(",");
        same = k === prev ? same + 1 : 0; prev = k;
        if (same >= 2) break;
      }
      if (els.length) { els[0].scrollIntoView({ block: "center", behavior: "instant" }); await frame(); }
    } else await frame();
    if (my !== seq) return;
    target = els.length ? els : null;
    cur = target ? st : null;
    const n = STEPS.length, partSteps = STEPS.filter((s) => s.part === st.part), nextPart = STEPS.findIndex((s, k) => k > i && s.part !== st.part);
    box.replaceChildren(...[
      h("div", { class: "tour-count" }, st.part === "Start" || st.done ? `${i + 1} of ${n}` : `${st.part} · ${partSteps.indexOf(st) + 1} of ${partSteps.length}`),
      h("div", { class: "tour-bar", "aria-hidden": "true" }, h("i", { style: `width:${((i + 1) / n) * 100}%` })),
      h("h2", {}, st.title),
      h("p", {}, st.text),
      st.demo ? (() => { const d = st.demo(); return d ? h("div", { class: "tour-demo", "aria-hidden": "true", inert: "" }, d) : null; })() : null,
      st.action ? h("button", { class: "btn block tour-try", onclick: () => {
        // the sample runs in the real quiz screen; the tour waits and picks up at the next step
        el.style.display = "none";
        st.action.run(() => { if (el) { el.style.display = ""; i++; show(); } });
      } }, st.action.label) : null,
      h("div", { class: "tour-acts" },
        st.done ? null : h("button", { class: "linkish tour-skip", onclick: () => endTour(true) }, "Skip tour"),
        !st.done && i > 0 && nextPart > 0 && STEPS[nextPart].part !== "Done" && partSteps.length > 1 ? h("button", { class: "linkish tour-skip", onclick: () => { i = nextPart; show(); } }, "Skip this part") : null,
        h("span", { class: "grow" }),
        i > 0 ? h("button", { class: "btn small soft", onclick: () => { i--; show(); } }, "Back") : null,
        h("button", { class: "btn small", onclick: () => { if (st.done) return endTour(true, "today"); i++; show(); } }, st.done ? "Start using CampusPilot" : i === 0 ? "Show me around" : "Next"))].filter(Boolean));
    last = "";
    if (target) { el.classList.remove("center"); hole.style.display = "block"; place(); loop(); }
    else { hole.style.display = "none"; box.style.top = box.style.bottom = ""; el.classList.add("center"); }
    el.classList.remove("moving");
    box.focus({ preventScroll: true });
  };
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape") endTour(true, prevTab);
    if (e.key === "ArrowRight" && i < STEPS.length - 1) { i++; show(); }
    if (e.key === "ArrowLeft" && i > 0) { i--; show(); }
  });
  el.cleanup = () => { seq++; cancelAnimationFrame(follow); };
  show();
}
export function endTour(seen = true, tab = null) {
  if (!el) return;
  el.cleanup?.(); el.remove(); el = null;
  if (seen) { saveSettings({ tourSeen: true }); chrome.storage.local.remove("freshInstall"); }
  if (tab) go(tab, tab === "courses" ? {} : { course: null });
}
/** After a fresh install, once Canvas is connected and the courses are loaded. */
export async function maybeTour() {
  if (state.settings?.tourSeen || !state.snapshot?.courses?.length) return;
  const { freshInstall } = await chrome.storage.local.get("freshInstall");
  if (freshInstall) startTour();
}
