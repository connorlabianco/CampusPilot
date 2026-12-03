// Regression tests for the question checks (lib/qtypes.js), built from real failures in exported practice:
// a true/false key that contradicts its explanation, numbers in the question that don't match the answer, counts that
// come out fractional, "which …?" asked as a number, a solution that corrects itself, a vector answer, doubled
// backslashes. Run: node tools/test-questions.mjs   (exits non-zero on any failure)
import { normalize, lastReject, recipeProblem, storedProblem, undoubleTex, parseQuestions } from "../lib/qtypes.js";
import { makeParts, clampSlides } from "../lib/checklist.js";

let bad = 0;
const expect = (name, ok, extra = "") => { if (!ok) { bad++; console.log("FAIL", name, extra); } };
const base = { items: ["1.1"], slide: 2, group: "g1", level: "understand", hint: "" };

// true/false: explanation must agree with the key
let q = normalize({ ...base, type: "tf", question: "A (+) sign goes with each combination containing c.", answer: false, reasons: ["r", "x", "y"], reason: 0, explanation: "True. The letter's presence gives (+)." });
expect("tf contradicting key is rejected", q === null && /contradicts/.test(lastReject()), lastReject());
q = normalize({ ...base, type: "tf", question: "Hypotheses are about parameters.", answer: true, reasons: ["r", "x", "y"], reason: 0, explanation: "True. They concern parameters." });
expect("tf agreeing key is kept", q !== null, lastReject());

// a choice question written as a number
q = normalize({ ...base, type: "numeric", question: "Which method correctly retrieves the main effect of factor A?", answer: 0, explanation: "…x" });
expect("which-question as numeric is rejected", q === null, lastReject());
q = normalize({ ...base, type: "numeric", question: "With MSE = 9, n1 = 5 and n2 = 7, find the standard error.", answer: 1.757, calc: "sqrt(9*(1/5+1/7))", explanation: "x" });
expect("ordinary numeric is kept", q !== null, lastReject());

// recipes: hidden values, fractional counts, LaTeX braces, value sets
const rq = (prompt, recipe) => ({ type: "numeric", prompt, data: { recipe } });
expect("hidden recipe values are caught", /not shown/.test(recipeProblem(rq("The means are 10, 12, 14 and sigma is 4. Find f.", { vars: { m1: { min: 10, max: 12, step: 1 } }, formula: "m1/4", decimals: 3 })) || ""));
expect("fractional counts are caught", /fractional/.test(recipeProblem(rq("a = {a}, k = {k}, r = {r}. How many blocks?", { vars: { a: [8, 10, 12], k: [4, 6], r: [6, 9] }, formula: "a*r/k", decimals: 0 })) || ""));
expect("LaTeX braces aren't placeholders", recipeProblem(rq("With $n = {n}$, $S_{yy} = {Syy}$ and $\\bar{y}$ given, find F.", { vars: { n: { min: 10, max: 40, step: 5 }, Syy: { min: 100, max: 500, step: 20 } }, formula: "Syy/(n-2)", decimals: 3 })) === null);
q = normalize({ ...base, type: "numeric", question: "A BIBD has $a = {a}$ treatments, blocks of size $k = {k}$, each replicated $r = {r}$ times. How many blocks?", recipe: { sets: [{ a: 7, k: 3, r: 3 }, { a: 4, k: 2, r: 3 }], vars: {}, formula: "a*r/k", decimals: 0 }, tolerance: 0, explanation: "b = ar/k" });
expect("recipe value sets are accepted", q !== null && q.data.recipe.sets?.length === 2 && recipeProblem(q) === null, lastReject() + " " + recipeProblem(q || {}));

// worked solutions
const work = (steps) => normalize({ ...base, type: "work", question: "Compute F. Round to 3 decimal places.", answer: 6, decimals: 3, steps, explanation: "x" });
expect("self-correcting solution is rejected", work([{ do: "a", help: "h", work: "SS_E = 70 - 36 - 38 = -4 (wait, check numbers) = 6" }, { do: "b", help: "h", work: "F = 6" }]) === null, lastReject());
expect("vector answer is rejected", work([{ do: "a", help: "h", work: "X^TX = 3" }, { do: "b", help: "h", work: "b = \\begin{pmatrix} 1 \\\\ 3.5 \\end{pmatrix}" }]) === null, lastReject());
expect("clean solution is kept", work([{ do: "a", help: "h", work: "MS = 12" }, { do: "b", help: "h", work: "F = 12/2 = 6" }]) !== null, lastReject());

// doubled backslashes are repaired, real line breaks aren't touched
expect("doubled backslashes repaired", undoubleTex("$\\\\sigma_\\\\tau^2$") === "$\\sigma_\\tau^2$");
expect("line breaks kept", undoubleTex("a & b \\\\ c") === "a & b \\\\ c");

// saved questions from older versions
expect("saved contradicting tf flagged", !!storedProblem({ type: "tf", prompt: "x", explanation: "True. y", data: { answer: false } }));
expect("saved good question passes", storedProblem({ type: "mcq", prompt: "Which?", explanation: "x", data: { options: ["a", "b"], answer: 0 } }) === null);

// rounds keep the checklist's plan even when it leaves the last section out
const sec = (n, k) => ({ title: `S${n}`, items: Array.from({ length: k }, (_, i) => ({ id: `${n}.${i + 1}`, text: "t", slides: [n] })) });
const cl = { sections: [sec(1, 3), sec(2, 4), sec(3, 2), sec(4, 1)], partPlan: [{ title: "A", sections: [1] }, { title: "B", sections: [2] }, { title: "C", sections: [3] }] };
const parts = makeParts(cl);
expect("plan kept when a section is left out", parts.length === 3 && parts[2].items.includes("4.1"), JSON.stringify(parts.map((p) => p.items)));

// replies: wrapped in a fence, cut off at the end, one broken question, an {"end": true} line
const qq = (i) => ({ type: "mcq", question: `Q${i}?`, options: ["a", "b"], answer: 0 });
const whole = JSON.stringify({ questions: [qq(1), qq(2), qq(3)], end: true });
expect("fenced reply parsed", parseQuestions("```json\n" + whole + "\n```").length === 3);
expect("cut-off reply keeps complete questions", parseQuestions(whole.slice(0, whole.indexOf('{"type":"mcq","question":"Q3')) + '{"type":"mcq","quest').length === 2);
expect("end marker isn't a question", parseQuestions(JSON.stringify(qq(1)) + '\n{"end":true}').length === 1);

// checklist pages past the end of the file (numbers printed on the slides) are dropped
const cp = clampSlides({ sections: [{ title: "A", items: [{ id: "1.1", text: "t", slides: [2, 40] }, { id: "1.2", text: "t", slides: [44] }] }] }, 27);
expect("pages past the file dropped", cp.fixed === 2 && cp.cl.sections[0].items[0].slides.join() === "2" && cp.cl.sections[0].items[1].slides.length === 0);

console.log(bad ? `${bad} failed` : "all question checks passed");
process.exit(bad ? 1 : 0);
