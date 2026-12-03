// "What CampusPilot does": everything it does, in six areas, each feature one tap away ("Show me", or "Set up" when
// it isn't on yet). Opens at the start of the tour and from Settings. The same words are on the website and the store.
import { h, $, state, go, openCourse } from "./core.js";
import { icon } from "../lib/icons.js";

export const WHY = [
  "It already has every lecture. Nothing to upload.",
  "It remembers what you got wrong and brings it back until you've got it.",
  "It knows when your exams are, and plans around them.",
  "Every question points to the exact slide it came from.",
];

const close = () => { const d = $("#sheet"); if (d.open) d.close(); };
const firstCourse = () => (state.snapshot?.courses || []).find((c) => !(state.settings.hiddenCourses || []).includes(c.id))?.id ?? null;
const settingsAt = (group) => { state.settingsOpen = group; go("settings"); };

/** The six areas: [title, [ [feature, how to reach it ] ] ]. A feature's `on()` says whether it's set up. */
export function areas() {
  const gsOn = () => chrome.permissions.contains({ origins: ["https://www.gradescope.com/*"] }).catch(() => false);
  return [
    ["Practice from your lectures", "spark", [
      ["Every lecture is curated into practice, flashcards and a review sheet", () => go("practice")],
      ["Missed ideas come back on later days until you've got them", () => go("practice")],
      ["Every question links to the exact slide it came from", () => { const id = firstCourse(); if (id != null) openCourse(id, "lectures"); }],
    ]],
    ["Exam prep", "timer", [
      ["Practice exams shaped like your real ones", () => go("practice")],
      ["How ready you are for each exam", () => go("practice")],
      ["Exam-style problems with step-by-step help", () => go("practice")],
    ]],
    ["What's due", "check", [
      ["Everything due across your courses, with new and moved items marked", () => go("today")],
      ["Gradescope work counts as turned in", () => settingsAt("connections"), gsOn],
    ]],
    ["Study schedule", "calendar", [
      ["Class times found from your syllabus", () => import("./weekai.js").then((m) => m.openWeek())],
      ["A daily plan that fits everything into your study times", () => import("./weekai.js").then((m) => m.openWeek()),
        async () => { const { week } = await chrome.storage.local.get("week"); return !!(week?.blocks || []).length; }],
    ]],
    ["Grades", "chart", [
      ["What-if calculator, with your syllabus's weights", () => { const id = firstCourse(); if (id != null) { state.courseSub = "grades"; openCourse(id, "grades"); } }],
    ]],
    ["Search and connections", "search", [
      ["Search slides and lecture recordings, down to the minute", () => import("./search.js").then((m) => m.openSearch())],
      ["Lecture notebooks from JupyterHub", () => settingsAt("connections")],
      ["Video speed control, up to 16x", () => settingsAt("advanced")],
      ["Export a whole course as one zip", () => go("courses", { course: null })],
    ]],
  ];
}

/** The interactive page (Settings › What CampusPilot does). */
export async function openFeatures() {
  const dlg = $("#sheet");
  const rows = [];
  for (const [title, ico, list] of areas()) {
    const items = [];
    for (const [text, run, on] of list) {
      const setUp = on ? !(await on()) : false;
      items.push(h("div", { class: "feat-row" }, h("span", { class: "grow" }, text),
        h("button", { class: "btn tiny soft", onclick: () => { close(); run(); } }, setUp ? "Set up" : "Show me")));
    }
    rows.push(h("div", { class: "feat-area" }, h("div", { class: "feat-head" }, h("span", { class: "ico-wrap" }, icon(ico, 16)), h("b", {}, title)), items));
  }
  dlg.replaceChildren(h("div", { class: "sheet-in" },
    h("div", { class: "sheet-head" }, h("div", { class: "grow" }, h("b", {}, "What CampusPilot does")), h("button", { class: "ghost", "aria-label": "Close", onclick: close }, icon("close", 18))),
    whyBlock(), ...rows));
  if (!dlg.open) dlg.showModal();
}

/** Why not just a chatbot: four lines. */
export const whyBlock = () => h("div", { class: "feat-why" }, h("b", {}, "Why not just ask a chatbot?"), h("ul", {}, WHY.map((w) => h("li", {}, w))));

/** A compact, read-only version for the start of the tour. */
export function featuresSummary() {
  return h("div", { class: "feat-sum" }, whyBlock(),
    h("div", { class: "feat-grid" }, areas().map(([title, ico]) => h("div", { class: "feat-chip" }, icon(ico, 14), h("span", {}, title)))));
}
