// Developer build only: "Test mode" answers curating's requests with made-up practice instead of asking Google, so
// loading, progress, closing Chrome and resuming can be tried as often as needed without spending any usage.
// Answers follow the real formats (checklist, missing slides, questions, answer checks, worked problems) closely
// enough to pass every check; the content is placeholder text, not the lecture.
import { isDevBuild } from "./devlog.js";

export async function testMode() {
  if (!isDevBuild()) return false;
  const { settings = {} } = await chrome.storage.local.get("settings").catch(() => ({}));
  return settings.devTestMode === true;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function checklist(pages) {
  const n = Math.max(2, Math.min(60, pages || 12));
  const items = [];
  for (let p = 1; p <= n; p += 2) {
    const slides = p + 1 <= n ? [p, p + 1] : [p];
    items.push({ text: `Test idea from slides ${slides.join(" and ")}: the variance of a sum of independent parts is the sum of their variances.`, kind: "result", slides,
      rules: [{ text: `For independent parts, $\\mathrm{Var}(X+Y) = \\mathrm{Var}(X) + \\mathrm{Var}(Y)$ (slide ${p}).`, cue: "How do variances combine for independent parts?", key: p % 4 === 1 }] });
  }
  const sections = [];
  for (let i = 0; i < items.length; i += 4) sections.push({ title: `Test section ${sections.length + 1}`, items: items.slice(i, i + 4) });
  return JSON.stringify({ sections, end: true });
}
function questions(ids) {
  ids = ids.length ? ids : ["1.1"];
  const qs = ids.map((id, k) => ({ type: "mcq", items: [id], slide: 1, group: `t${k}`, level: "understand",
    question: `For idea ${id}: how do the variances of two independent parts combine?`,
    options: ["They add together", "They subtract", "They multiply", "They cancel out"], answer: 0,
    why: ["Independent variances add.", "Variances never subtract.", "They don't multiply.", "They don't cancel."], hint: "Think about spread.",
    explanation: "Variances of independent parts add: $\\mathrm{Var}(X+Y) = \\mathrm{Var}(X) + \\mathrm{Var}(Y)$." }));
  qs.push({ type: "numeric", items: [ids[0]], slide: 1, group: "tn", level: "apply", question: "Part A has variance 4 and part B has variance 9, independently. What is the variance of their sum?",
    answer: 13, calc: "4+9", tolerance: 0.01, explanation: "$4 + 9 = 13$." });
  return JSON.stringify({ questions: qs, end: true });
}
const WORK = JSON.stringify({ questions: [{ type: "work", items: ["1.1"], slide: 1, group: "tw", level: "apply",
  question: "Independent parts have variances 4 and 9. Find the standard deviation of their sum. Round to 3 decimal places.",
  plan: { question: "Which fact do you need first?", options: ["Variances of independent parts add", "Standard deviations add", "Means multiply"], answer: 0 },
  steps: [{ do: "Add the variances", help: "Independent parts", work: "$4 + 9 = 13$" }, { do: "Take the square root", help: "SD is the root of the variance", work: "$\\sqrt{13} = 3.606$" }],
  answer: 3.606, calc: "sqrt(4+9)", decimals: 3, explanation: "$\\sqrt{13} = 3.606$." }], end: true });

/** A made-up reply to one of curating's prompts, delivered in pieces like a real one. */
export async function fakeReply(prompt, { pageCount = 12, onText } = {}) {
  let text;
  if (/# Check these practice questions/.test(prompt)) text = JSON.stringify({ wrong: [], end: true });
  else if (/# How long will these take/.test(prompt)) text = JSON.stringify({ assignments: [], end: true });
  else if (/missing slides|, missing slide/.test(prompt)) {
    const slides = [...new Set((prompt.match(/slide[s]? ([\d, and]+)/gi) || []).flatMap((m) => m.match(/\d+/g) || []).map(Number))].slice(0, 8);
    text = JSON.stringify({ sections: [{ title: "Test wrap-up", items: [{ text: "Test idea covering the slides that were missed.", kind: "idea", slides: slides.length ? slides : [1], rules: [] }] }], skip: [] });
  } else if (/# Lecture checklist:/.test(prompt)) text = checklist(pageCount);
  else if (/one exam-style problem/.test(prompt)) text = WORK;
  else {
    const block = (prompt.match(/## Items in this part[^\n]*\n([\s\S]*?)(\n## |$)/) || [])[1] || "";
    const ids = [...block.matchAll(/^- \[([\d.]+)\]/gm)].map((m) => m[1]);
    const more = ids.length ? [] : [...prompt.matchAll(/belongs to item \[([\d.]+)\]/g)].map((m) => m[1]).slice(0, 3);
    text = questions(ids.length ? ids : more);
  }
  const step = Math.ceil(text.length / 5);
  for (let i = step; i < text.length + step; i += step) { await wait(400); onText?.(text.slice(0, i)); }
  return { text, model: "test-mode" };
}
