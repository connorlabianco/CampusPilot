// Question formats that CampusPilot can check by itself (no AI needed once imported), and that test the idea,
// not the wording: multiple choice with reasons, true/false + why, select all, match, order the steps,
// numbers with tolerance (with fresh-number recipes), spot the mistake, step-by-step problems, and
// explain-in-your-own-words graded by key points. Pure functions (tested in Node).
import { repairLatexJson } from "./rich.js";
import { parseFormula, instantiate, fill, closeEnough, calc } from "./formula.js";
import { questionId } from "./quiz.js";
import { newTags } from "./tag.js";

/**
 * The answer, checked: CampusPilot works out "calc" (the calculation with the problem's numbers) itself and, when the
 * AI's own number disagrees, uses its own. A calc that doesn't work out leaves the AI's number (the answer check
 * still looks at it). NaN when there's no usable number at all.
 */
export function checkedAnswer(answer, calcSrc, close = null) {
  const a = Number(answer);
  if (calcSrc == null || String(calcSrc).trim() === "") return a;
  let c;
  try { c = calc(String(calcSrc).replace(/×|·/g, "*").replace(/−/g, "-"), {}); } catch { return a; }
  if (!Number.isFinite(c)) return a;
  if (!Number.isFinite(a)) return c;
  const ok = close != null ? Math.abs(a - c) <= close * 1.02 + 1e-12 : Math.abs(a - c) <= Math.max(Math.abs(c) * 0.005, 1e-9);
  return ok ? a : c;
}

export const TYPES = ["mcq", "multi", "tf", "match", "order", "numeric", "error", "steps", "explain", "work"];

export const QUESTION_FORMAT = `## Reply format
Reply with ONLY one code block tagged \`campuspilot-quiz\`, written directly in your reply (not in an artifact, canvas or file). Inside it, put ONE question per line, each a complete JSON object. After the last question, end the block with the line {"end":true,"count":<how many questions you wrote>} (CampusPilot only accepts a reply that has this line, so it knows nothing was cut off). Every question has:
"type", "items" (the item ids it tests, like ["2.3"]), "slide" (the slide number), "group" (same value for versions of the same question, like "g7"), "level" ("recall", "understand" or "apply"), "question", "hint", "explanation" (why the answer is right, in a sentence or two). Optional: "rules" (the ids of the item rules the answer depends on, like ["2.3a"], when the request lists rules) and "plan": true (only on a "which method fits?" question, when the request asks for one).
"hint" is one short nudge toward the idea needed (for example "Think about what randomization protects against."). A hint must never make the answer obvious: don't name the deciding fact, count or rule, don't rule out options, and for "order" questions don't name what to sort by. Each step of a "steps" problem gets its own "hint" too.
For "order" questions, the question itself says what the order is (steps of a method in sequence, or ranking from least to most of something).
Types, with their extra fields:
\`\`\`campuspilot-quiz
{"type":"mcq","items":["1.2"],"slide":4,"group":"g1","level":"understand","question":"…","options":["…","…","…","…"],"answer":2,"why":["why A is wrong","why B is wrong","why C is right","why D is wrong"],"explanation":"…"}
{"type":"multi","items":["1.3"],"slide":5,"group":"g2","level":"recall","question":"Which of these are required for …? (select all)","options":["…","…","…","…"],"answers":[0,2],"explanation":"…"}
{"type":"tf","items":["1.4"],"slide":5,"group":"g3","level":"understand","question":"<statement>","answer":false,"reasons":["<the real reason>","<a plausible wrong reason>","<another wrong reason>"],"reason":0,"explanation":"False. …"}
{"type":"match","items":["2.1","2.2"],"slide":7,"group":"g4","level":"understand","question":"Match each situation to the method that fits.","pairs":[["<left>","<right>"],["…","…"],["…","…"]],"explanation":"…"}
{"type":"order","items":["2.4"],"slide":8,"group":"g5","level":"recall","question":"Put the steps of … in order.","steps":["<first>","<second>","<third>","<fourth>"],"explanation":"…"}
{"type":"numeric","items":["3.1"],"slide":10,"group":"g6","level":"apply","question":"A sample of {n} has mean {xbar} and standard deviation {s}. Find the standard error.","recipe":{"vars":{"n":{"min":10,"max":60,"step":1},"xbar":{"min":20,"max":80,"step":0.5},"s":{"min":2,"max":12,"step":0.5}},"formula":"s/sqrt(n)","decimals":3},"tolerance":"1%","unit":"","explanation":"SE = s / √n."}
{"type":"numeric","items":["3.2"],"slide":11,"group":"g7","level":"apply","question":"<a problem with fixed numbers>","answer":4.27,"calc":"(12.4-8.13)/1","tolerance":0.01,"unit":"","explanation":"…"}
{"type":"error","items":["3.3"],"slide":12,"group":"g8","level":"apply","question":"This solution has one mistake. Which line?","lines":["<line 1>","<line 2>","<line 3>","<line 4>"],"wrong":2,"fix":"<what line 3 should say>","explanation":"…"}
{"type":"steps","items":["3.1","3.4"],"slide":13,"group":"g9","level":"apply","question":"<the problem, with {placeholders} if it uses a recipe>","example":"<a fully worked example of a similar problem, step by step>","recipe":{"vars":{"a":{"min":2,"max":9,"step":1}}},"steps":[{"question":"<what to do first?>","options":["…","…","…"],"answer":1,"hint":"…"},{"question":"<compute …>","formula":"a*2","tolerance":"1%","hint":"…"},{"question":"<final answer?>","answer":12.5,"tolerance":0.05}],"explanation":"…"}
{"type":"work","items":["3.2"],"slide":12,"group":"g11","level":"apply","question":"<a full exam-style problem to work out on paper, with fixed numbers. End by stating the rounding, for example: Round your final answer to 3 decimal places.>","plan":{"question":"Which approach fits this problem?","options":["<the right approach>","<a tempting wrong approach>","<another wrong approach>"],"answer":0},"steps":[{"do":"<what this step does, in a few words>","help":"<what to do in this step, for a student who is stuck: the idea and the setup, WITHOUT the step's result>","work":"<this step fully worked, exact fractions kept>"},{"do":"…","help":"…","work":"…"}],"answer":0.375,"calc":"3/8","exact":"\\\\frac{3}{8}","decimals":3,"unit":"","explanation":"…"}
{"type":"explain","items":["4.1"],"slide":15,"group":"g10","level":"understand","question":"In your own words, why …?","answer":"<a model answer>","points":["<key idea a good answer must include>","<another key idea>"],"explanation":"…"}
{"end":true,"count":10}
\`\`\`
Rules: "answer"/"answers"/"reason"/"wrong" are 0-based positions. Recipes: "vars" give a range (min, max, step) or a list of values; "formula" uses only + - * / ^, parentheses, the variable names and sqrt, abs, exp, ln, log, min, max, round, choose, fact, phi (normal CDF), pi, e. Put {name} in the question where each value goes. In "steps", a step is either multiple choice ("options" + "answer"), a fixed number ("answer"), or computed from the recipe ("formula"). When a "steps" problem has a recipe, every number step MUST use "formula" (a fixed "answer" would be wrong once the numbers change), its multiple-choice steps must not contain numbers, and its "example" and "explanation" use the {placeholders} instead of numbers.
"calc" (on a fixed-number "numeric" question and on a "work" problem): the whole calculation of the final answer as one expression with the problem's actual numbers, using only + - * / ^, parentheses and the functions listed above (no variable names). CampusPilot works it out itself to check "answer".
In "work" (a problem the student works out on paper): 2 to 6 steps; "help" and "work" use the lecture's own notation and symbols, in LaTeX; keep exact fractions and symbols through every step and round only the final answer, to the "decimals" the question states; "answer" is that final number and "exact" its exact form if it has one. No recipe: the numbers are fixed.
Use "explain" for at most 1 question in 8. Never use "All/None of the above"; options get shuffled.
Quality (every question):
- True/false: make about half of them true. A false statement changes one specific thing in a true one. The "explanation" starts with "True." or "False.", matching "answer".
- Multiple choice: every option about the same length and detail, so the longest or most careful one isn't the giveaway. Wrong options are mistakes a student who studied could make (a wrong formula, a swapped condition, a common confusion), never silly ones.
- One thing to answer: a "numeric" or "work" question asks for exactly ONE final number and names it ("Find $b_1$."), never several values or a vector. A question asking "which …?" is "mcq", never "numeric".
- Answerable from the question alone: include every table value, critical value or software output the solution needs. Never ask the student to run R or look something up that isn't given.
- Recipes: every value in "vars" appears in the question as {name} (a value the student can't see would change the answer without them knowing). Values that must fit together (a design's sizes, counts that must divide evenly, a count that depends on another value) go in "sets" as whole combinations, for example "recipe":{"sets":[{"a":7,"k":3,"r":3},{"a":4,"k":2,"r":3}],"vars":{},"formula":"a*r/k","decimals":0}, never as independent ranges. A count comes out a whole number for every choice.
- Write each "work" solution once, cleanly. If the numbers don't work out, change the problem's numbers before writing it; never correct yourself inside the steps.
- Never mention slide or page numbers in the question text ("slide" says where it's from).
- Test what the course would examine. Skip history and trivia (who invented a method, when, where it was first used) unless the lecture's own exercises ask about it.
Math in LaTeX between dollar signs, with every backslash doubled inside JSON (\\\\frac). This includes every option, reason and step that contains a symbol, formula or variable: "$\\\\sigma^2 = 4$", never a bare \\\\sigma. Code in a block fenced with ~~~.`;

// ---------- reading replies ----------
// Accepts one JSON object per line (cut-off replies keep their finished lines) or the older {"questions":[…]}.
export function parseQuestions(text) {
  const t = newTags(text);
  const at = t.indexOf("```campuspilot-quiz");
  let body = at >= 0 ? t.slice(at + 19) : t;
  const end = body.search(/\n```\s*(\n|$)/);
  if (end >= 0) body = body.slice(0, end);
  const out = [];
  // Whole-object form first
  // a reply wrapped in a ```json fence (or with words before it) is still the whole object
  const trimmed = body.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  if (/^\{\s*"questions"/.test(trimmed)) {
    for (const cand of [repairLatexJson(trimmed), trimmed]) {
      try { const o = JSON.parse(cand); (o.questions || []).forEach((q) => out.push(q)); return out; } catch { /* lines */ }
    }
  }
  // Line form (also objects spread over a few lines). A whole object that didn't parse (cut off at the end, or one
  // broken question) is read from inside its "questions" list, so every complete question in it is still kept.
  const inner = body.search(/"questions"\s*:\s*\[/);
  const scan = inner >= 0 ? body.slice(body.indexOf("[", inner) + 1) : body;
  let buf = "", depth = 0, inStr = false, esc = false;
  for (const ch of scan) {
    if (depth === 0 && ch !== "{") continue;
    buf += ch;
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        for (const cand of [repairLatexJson(buf), buf]) {
          try {
            const o = JSON.parse(cand);
            if (Array.isArray(o.questions)) out.push(...o.questions);
            else if (o.type || o.question || o.prompt) out.push(o); // not {"end": true} and the like
            break;
          } catch { /* skip broken */ }
        }
        buf = "";
      }
    }
  }
  return out;
}

const str = (v) => String(v ?? "").trim();
const idx = (v, n) => { const i = /^[A-Z]$/i.test(String(v)) ? String(v).toUpperCase().charCodeAt(0) - 65 : Number(v); return Number.isInteger(i) && i >= 0 && i < n ? i : -1; };
const list = (v, max = 8) => (Array.isArray(v) ? v.map(str).filter(Boolean).slice(0, max) : []);

function validRecipe(r) {
  if (!r || typeof r !== "object") return null;
  const vars = {};
  for (const [k, spec] of Object.entries(r.vars || {})) {
    if (!/^[A-Za-z_]\w*$/.test(k)) return null;
    if (Array.isArray(spec) && spec.length && spec.every((x) => Number.isFinite(Number(x)))) vars[k] = spec.map(Number);
    else if (spec && Number.isFinite(Number(spec.min)) && Number.isFinite(Number(spec.max)) && Number(spec.max) >= Number(spec.min)) vars[k] = { min: Number(spec.min), max: Number(spec.max), step: Number(spec.step) || undefined };
    else return null;
  }
  const out = { vars, decimals: Number.isInteger(r.decimals) ? r.decimals : null };
  // "sets": whole combinations of values that must fit together ([{a:7,k:3,r:3}, …]); every set has the same names
  if (Array.isArray(r.sets) && r.sets.length) {
    const sets = r.sets.filter((x) => x && typeof x === "object").map((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, Number(v)]))).slice(0, 40);
    const names = Object.keys(sets[0] || {}).sort().join();
    if (!names || sets.some((x) => Object.keys(x).sort().join() !== names || Object.entries(x).some(([k, v]) => !/^[A-Za-z_]\w*$/.test(k) || !Number.isFinite(v)))) return null;
    if (Object.keys(sets[0]).some((k) => k in vars)) return null;
    out.sets = sets;
  }
  if (r.formula != null) {
    try { parseFormula(String(r.formula)); out.formula = String(r.formula); } catch { return null; }
  }
  return out;
}

/** One AI question → { type, prompt, data, items, slide, group, level, explanation } or null if unusable. */
// A choice that is a worked-out value ("2.45", "SE = 2", "$\\approx 1.22$ cm"), not a formula like "$s^2/n$" or words.
// Such a choice is only right for one set of numbers, so it can't sit in a step whose numbers change.
function isValueChoice(o) {
  const t = String(o).replace(/\{\w+\}/g, "").replace(/\$/g, "").replace(/\\(approx|left|right|,|;|!)/g, " ").trim();
  const value = String.raw`[-−]?\d[\d.,]*\s*(%|°|\s[a-zA-Zμ°²³/]{1,6})?\.?$`;
  return new RegExp(String.raw`^[^\d^_{}\\]{0,12}?(=|≈|~)?\s*` + value).test(t) || new RegExp(String.raw`(=|≈)\s*` + value).test(t);
}
// Why the last normalize() call said no (for the developer log): "" when it said yes.
let rejected = "";
export const lastReject = () => rejected;
const no = (why) => { rejected = why; return null; };
// Math whose backslashes got doubled once too often ("\\\\sigma" arrives as \\sigma and draws as a line break plus
// "sigma"): two backslashes before a command name go back to one. A real line break (\\\\ before a space, a digit
// or the end) is left alone.
export const undoubleTex = (v) => (typeof v === "string" ? v.replace(/(?<!\\)\\\\(?=[a-zA-Z]{2,})/g, "\\")
  : Array.isArray(v) ? v.map(undoubleTex) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, undoubleTex(x)])) : v);
// A worked solution that stops to correct itself ("wait", "check the numbers") was built on numbers that don't work.
const SELF_FIX = /\bwait\b|check (the )?numbers|let me (re-?)?check|\boops\b|\bcorrection:|that can'?t be right|\bactually,? (it|this|we)/i;
export function normalize(q) {
  rejected = "";
  q = undoubleTex(q);
  const r = normalizeInner(q);
  if (!r && !rejected) rejected = "incomplete or malformed";
  return r;
}
function normalizeInner(q) {
  const type = str(q.type).toLowerCase();
  const prompt = str(q.question || q.prompt);
  // Skip unfilled template lines ("…", "<statement>") in case an AI echoes the format back.
  const placeholder = (x) => /^(…|\.\.\.|<[^>]*>)$/.test(String(x ?? "").trim());
  if (!TYPES.includes(type) || !prompt || placeholder(prompt) || [].concat(q.options || []).some(placeholder)) return null;
  if ((JSON.stringify(q).match(/…|<[a-z][^<>]{0,40}>/gi) || []).length >= 2) return null; // still has template placeholders
  const base = { type, prompt, items: list(q.items, 6), slide: Number(String(q.slide ?? "").match(/\d+/)?.[0]) || null,
    group: str(q.group).slice(0, 30) || null, level: ["recall", "understand", "apply"].includes(q.level) ? q.level : "understand",
    explanation: str(q.explanation), hint: str(q.hint).slice(0, 400), time: q.time ? str(q.time) : null,
    rules: list(q.rules, 6).filter((r) => /^\d+\.\d+[a-h]$/.test(r)), plan: q.plan === true && type === "mcq" };
  const d = {};
  if (type === "mcq") {
    d.options = list(q.options, 6); d.answer = idx(q.answer, d.options.length); d.why = Array.isArray(q.why) ? q.why.map(str).slice(0, d.options.length) : [];
    if (d.options.length < 2 || d.answer < 0) return null;
  } else if (type === "multi") {
    d.options = list(q.options, 8); d.answers = [...new Set((q.answers || []).map((a) => idx(a, d.options.length)).filter((a) => a >= 0))];
    if (d.options.length < 3 || !d.answers.length) return null;
  } else if (type === "tf") {
    d.answer = typeof q.answer === "boolean" ? q.answer : /^(true|t|yes)$/i.test(str(q.answer));
    d.reasons = list(q.reasons, 5); d.reason = idx(q.reason, d.reasons.length);
    if (d.reasons.length && d.reason < 0) d.reasons = [];
    // the explanation starts "True." or "False." (the format asks for it): it must agree with the key
    const says = str(q.explanation).match(/^\W*(true|false)\b/i)?.[1];
    if (says && (says.toLowerCase() === "true") !== d.answer) return no("true/false key contradicts its explanation");
  } else if (type === "match") {
    d.pairs = (q.pairs || []).filter((p) => Array.isArray(p) && str(p[0]) && str(p[1])).map((p) => [str(p[0]), str(p[1])]).slice(0, 7);
    if (d.pairs.length < 2 || new Set(d.pairs.map((p) => p[1])).size !== d.pairs.length) return null;
  } else if (type === "order") {
    d.steps = list(q.steps, 8);
    if (d.steps.length < 3) return null;
  } else if (type === "numeric") {
    d.tolerance = q.tolerance ?? null; d.unit = str(q.unit);
    d.recipe = validRecipe(q.recipe);
    if (d.recipe?.formula) { if (!instantiate(d.recipe)) return no("recipe formula doesn't work"); }
    else {
      // a "which …?" question (or one with no numbers at all) is a choice question, not something to compute
      if (/^\W*(which|what (command|function|code|method|formula|test|model|predictor|term)\b)/i.test(prompt) || !/\d/.test(prompt)) return no("a choice question written as a number question");
      d.recipe = null; d.answer = checkedAnswer(q.answer, q.calc); if (!Number.isFinite(d.answer)) return no("answer doesn't match its own calculation");
    }
  } else if (type === "error") {
    d.lines = list(q.lines, 10); d.wrong = idx(q.wrong, d.lines.length); d.fix = str(q.fix);
    if (d.lines.length < 2 || d.wrong < 0) return null;
  } else if (type === "steps") {
    d.example = str(q.example); d.recipe = validRecipe(q.recipe);
    d.steps = (q.steps || []).map((s) => {
      const st = { question: str(s.question || s.prompt), hint: str(s.hint).slice(0, 300) };
      if (!st.question) return null;
      if (Array.isArray(s.options) && s.options.length >= 2) { st.options = list(s.options, 6); st.answer = idx(s.answer, st.options.length); if (st.answer < 0) return null; }
      else if (s.formula != null && d.recipe) { try { parseFormula(String(s.formula)); st.formula = String(s.formula); } catch { return null; } st.tolerance = s.tolerance ?? null; }
      else { st.answer = Number(s.answer); if (!Number.isFinite(st.answer)) return null; st.tolerance = s.tolerance ?? null; }
      return st;
    }).filter(Boolean).slice(0, 8);
    if (!d.steps.length) return null;
    if (d.recipe && !instantiate({ ...d.recipe, formula: d.recipe.formula || "0" })) return null;
    // Fresh numbers each time: a step with a fixed number (or numbers in its choices) would go wrong once they change.
    if (d.recipe && d.steps.some((st) => (!st.formula && !st.options) || (st.options && st.options.some(isValueChoice)))) return null;
  } else if (type === "work") {
    d.decimals = Number.isInteger(Number(q.decimals)) && q.decimals >= 0 && q.decimals <= 8 ? Number(q.decimals) : 2;
    d.answer = checkedAnswer(q.answer, q.calc, 0.5 * 10 ** -d.decimals); if (!Number.isFinite(d.answer)) return no("answer doesn't match its own calculation");
    d.exact = str(q.exact).slice(0, 200); d.unit = str(q.unit);
    d.steps = (q.steps || []).map((s) => { const st = { do: str(s.do || s.title).slice(0, 140), help: str(s.help || s.hint).slice(0, 900), work: str(s.work || s.solution).slice(0, 1500) }; return st.work && !placeholder(st.work) ? { ...st, help: st.help || st.do } : null; }).filter(Boolean).slice(0, 8);
    if (d.steps.length < 2) return null;
    if (d.steps.some((st) => SELF_FIX.test(st.work) || SELF_FIX.test(st.help))) return no("worked solution corrects itself midway");
    // one final number: a solution that ends in a vector or matrix asked for several values
    if (/\\begin\{[pbv]?matrix\}/.test(d.steps[d.steps.length - 1].work)) return no("asks for several values (ends in a vector)");
    const po = list(q.plan?.options, 5), pa = idx(q.plan?.answer, po.length);
    d.plan = po.length >= 2 && pa >= 0 ? { question: str(q.plan.question) || "Which approach fits this problem?", options: po, answer: pa } : null;
  } else if (type === "explain") {
    d.answer = str(q.answer); d.points = list(q.points, 6);
    if (!d.answer || d.points.length < 1) return null;
  }
  return { ...base, data: d };
}

/** Bank records (v2), attached to one lecture (or course-wide), with versions grouped. */
export function toRecordsV2(qs, { courseId, lecture = null, part = null, mode = "mastery", batch = Date.now(), now = Date.now() }) {
  return qs.map((q, i) => ({
    id: questionId(courseId, `${lecture?.key || ""}|${q.type}|${q.prompt}|${JSON.stringify(q.data).slice(0, 200)}`),
    v: 2, courseId, lectureKey: lecture?.key || null, lectureTitle: lecture?.title || "", module: lecture?.module || "",
    topic: q.items.length ? `Item ${q.items.join(", ")}` : lecture?.title || "General",
    type: q.type, prompt: q.prompt, data: q.data, items: q.items, slide: q.slide, time: q.time,
    group: q.group ? `${lecture?.key || courseId}:${batch}:${q.group}` : null, level: q.level, explanation: q.explanation, hint: q.hint || "",
    ...(q.rules?.length ? { rules: q.rules } : {}), ...(q.plan ? { plan: true } : {}),
    part, mode, source: "ai", createdAt: now + i, box: 0, due: now, seen: 0, right: 0, wrong: 0, last: null, streak: 0,
  }));
}

// ---------- grading (all offline) ----------
const round = (x, dec) => (dec == null ? Number(x.toPrecision(4)) : Number(x.toFixed(dec)));

/** Fresh numbers for a question (numeric/steps with a recipe). Returns { vars, answer, stepAnswers } */
export function prepare(q, rand = Math.random) {
  const d = q.data || {};
  if (!d.recipe) return null;
  const inst = d.recipe.formula ? instantiate(d.recipe, rand) : (() => { const r = instantiate({ ...d.recipe, formula: "0" }, rand); return r && { vars: r.vars, answer: null }; })();
  if (!inst) return null;
  const stepAnswers = (d.steps || []).map((s) => (s.formula ? calc(s.formula, inst.vars) : null));
  return { vars: inst.vars, answer: inst.answer, stepAnswers };
}
export const filled = (text, inst) => (inst ? fill(text, inst.vars) : text);
export const shownNumber = (x, q) => round(Number(x), q.data?.recipe?.decimals ?? null);

export function gradeMulti(picked, answers) {
  const set = new Set(answers), p = new Set(picked);
  const hits = [...p].filter((x) => set.has(x)).length, extra = [...p].filter((x) => !set.has(x)).length;
  if (hits === set.size && !extra) return "right";
  if (hits / set.size >= 0.5 && extra <= 1) return "partial";
  return "wrong";
}
export function gradeMatch(chosen, pairs) {
  const ok = pairs.filter((p, i) => chosen[i] === p[1]).length;
  return ok === pairs.length ? "right" : ok / pairs.length >= 0.5 ? "partial" : "wrong";
}
export function gradeOrder(order, steps) {
  const inPlace = order.filter((s, i) => s === steps[i]).length;
  return inPlace === steps.length ? "right" : inPlace / steps.length >= 0.6 ? "partial" : "wrong";
}
/** A typed number: "0.375", "3/8", "37.5%" is NOT converted (the question says the form), "1,250". NaN when it isn't one. */
export function typedNumber(given) {
  const s = String(given ?? "").replace(/,/g, "").replace(/−/g, "-").trim();
  const f = s.match(/^(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (f) return Number(f[2]) ? Number(f[1]) / Number(f[2]) : NaN;
  const m = s.match(/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i);
  return m ? Number(m[0]) : NaN;
}
/** A worked problem's final answer: right when it rounds to the same value at the stated decimals (an exact fraction
 *  or more decimals than asked are fine too). */
export function gradeWork(given, d) {
  const g = typedNumber(given);
  if (!Number.isFinite(g)) return "wrong";
  const half = 0.5 * 10 ** -(d.decimals ?? 2);
  return Math.abs(g - d.answer) <= half * 1.02 + 1e-12 ? "right" : "wrong";
}
export function gradeNumeric(given, answer, tolerance) { return closeEnough(given, answer, tolerance) ? "right" : "wrong"; }
export function gradePoints(ticked, total) { return ticked >= total ? "right" : ticked / total >= 0.5 ? "partial" : "wrong"; }
export function gradeSteps(results) { // results: [true/false]
  const ok = results.filter(Boolean).length;
  return ok === results.length ? "right" : ok / results.length >= 0.5 ? "partial" : "wrong";
}

// ---------- sessions ----------
const shuffle = (a, rand = Math.random) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
// One question per version group: the least seen version, so wording keeps changing.
export function pickVersions(qs, rand = Math.random) {
  const groups = new Map();
  for (const q of qs) { const k = q.group || q.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(q); }
  return [...groups.values()].map((g) => shuffle(g, rand).sort((a, b) => (a.seen || 0) - (b.seen || 0))[0]);
}

// First pass through a part: which kind of question to open an item with (clear, quick to answer, auto-graded).
const FIRST = { mcq: 0, multi: 1, numeric: 2, match: 3, order: 3, tf: 4, error: 5, steps: 6, work: 8, explain: 9 };
/** One question per checklist item: the one seen least, preferring clear first-look formats. */
export function onePerItem(qs, rand = Math.random) {
  const byItem = new Map();
  for (const q of qs) { const k = q.items?.[0] || q.group || q.id; if (!byItem.has(k)) byItem.set(k, []); byItem.get(k).push(q); }
  return [...byItem.values()].map((list) => shuffle(list, rand).sort((a, b) => (a.seen || 0) - (b.seen || 0) || (FIRST[a.type] ?? 5) - (FIRST[b.type] ?? 5))[0]);
}

/** About how long a round of these questions takes, to the nearest 5 minutes (a few missed ones coming back included). */
const TAKES = { tf: 0.5, mcq: 0.7, multi: 0.8, match: 1, order: 1, error: 1.2, numeric: 1.5, explain: 2, steps: 2.5, work: 5 };
export const roundMinutes = (list) => Math.max(5, Math.round((list.reduce((a, q) => a + (TAKES[q.type] ?? 1), 0) * 1.15) / 5) * 5);

/** A mastery part: one question per item of the part (more only for missed ones, added while you go),
 *  plus a few from earlier parts (due or weakest first). */
export function partSession(bank, { lectureKey, part, earlierParts = [], mix = 3, rand = Math.random }) {
  const pool = pickVersions(bank.filter((q) => q.v === 2 && q.lectureKey === lectureKey && q.part === part), rand);
  const mine = onePerItem(pool, rand);
  // Every round has the part's "which method fits?" question and its problem to work out on paper, when the part has
  // them, even if another question was picked for the same idea.
  for (const want of [(q) => q.plan, (q) => q.type === "work"]) {
    if (mine.some(want)) continue;
    const extra = pool.filter(want).sort((x, y) => (x.seen || 0) - (y.seen || 0))[0];
    if (extra) mine.push(extra);
  }
  const earlier = onePerItem(pickVersions(bank.filter((q) => q.v === 2 && q.lectureKey === lectureKey && earlierParts.includes(q.part)), rand), rand)
    .sort((a, b) => (a.due || 0) - (b.due || 0) || (a.box || 0) - (b.box || 0)).slice(0, mix);
  // Lecture order inside the part (items "2.1" before "2.3"), earlier-part review spread in.
  // Within an idea: quick checks first, then understanding, then applying, then explaining in your own words.
  const STAGE = { tf: 0, mcq: 1, multi: 1, match: 2, order: 2, numeric: 3, error: 3, steps: 4, explain: 5, work: 6 };
  const key = (q) => (q.items?.[0] || "999").split(".").map((x) => x.padStart(3, "0")).join(".");
  // The problem worked on paper closes the round: by then every idea it needs has come up.
  const ordered = mine.sort((a, b) => (a.type === "work") - (b.type === "work") || key(a).localeCompare(key(b)) || (STAGE[a.type] ?? 3) - (STAGE[b.type] ?? 3));
  const out = [...ordered];
  earlier.forEach((q, i) => out.splice(Math.min(out.length, Math.round(((i + 1) * out.length) / (earlier.length + 1)) + i), 0, q));
  return out;
}

/** Assessment from the pool: a random sample of items, one fresh-as-possible question each, apply-heavy. */
export function poolAssessment(bank, { lectureKeys, count = 15, rand = Math.random, avoid = new Set() }) {
  const pool = bank.filter((q) => q.v === 2 && lectureKeys.includes(q.lectureKey) && q.type !== "explain");
  const byItem = new Map();
  for (const q of pool) for (const it of q.items?.length ? [q.items[0]] : [q.id]) { const k = `${q.lectureKey}|${it}`; if (!byItem.has(k)) byItem.set(k, []); byItem.get(k).push(q); }
  const picks = [];
  const used = new Set();
  const levelW = { apply: 3, understand: 2, recall: 1 };
  for (const k of shuffle([...byItem.keys()], rand)) {
    if (picks.length >= count) break;
    const cands = byItem.get(k).filter((q) => !used.has(q.group || q.id));
    if (!cands.length) continue;
    // Prefer versions you haven't seen in recent assessments, then higher-level questions.
    const best = shuffle(cands, rand).sort((a, b) => (avoid.has(a.id) - avoid.has(b.id)) || ((levelW[b.level] || 1) - (levelW[a.level] || 1)) || ((a.seen || 0) - (b.seen || 0)))[0];
    picks.push(best); used.add(best.group || best.id);
  }
  return shuffle(picks, rand);
}

/**
 * What's wrong with a fresh-numbers question, or null when it holds up: every {placeholder} has a value, every value
 * is shown in the question (a hidden one would change the answer without the student seeing it), the formula works
 * for many random picks, a whole-number answer (decimals 0: a count, degrees of freedom) is whole every time, and the
 * numbers really change.
 */
export function recipeProblem(q) {
  const rcp = q.data?.recipe || q.recipe;
  if (!rcp) return null;
  const names = [...Object.keys(rcp.vars || {}), ...Object.keys(rcp.sets?.[0] || {})];
  const shown = [q.prompt, q.question, ...((q.data?.steps || q.steps || []).map((st) => st.question || ""))].join(" ");
  // the same reading as fill() (lib/formula.js): a brace after a LaTeX command, ^ or _ (\\bar{x}, S_{yy}, x^{n}) is math, not a value
  const used = [...String(shown).matchAll(/(\\[a-zA-Z]+|[\^_])?\{(\w+)\}/g)].filter((x) => !x[1]).map((x) => x[2]);
  if (used.some((v) => !names.includes(v))) return "a {placeholder} has no value";
  const hidden = names.filter((v) => !used.includes(v));
  if (hidden.length) return `values not shown in the question: ${hidden.join(", ")}`;
  if (!rcp.formula) return null;
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const r = instantiate(rcp);
    if (!r || !Number.isFinite(r.answer) || Math.abs(r.answer) > 1e12) return "the formula doesn't work for every pick";
    if (rcp.decimals === 0 && Math.abs(r.answer - Math.round(r.answer)) > 1e-9) return "a whole-number answer comes out fractional";
    seen.add(r.answer);
  }
  if (names.length && seen.size < 2 && !(rcp.sets?.length === 1 || Object.values(rcp.vars || {}).every((x) => Array.isArray(x) && x.length === 1))) return "the numbers never change";
  return null;
}

/**
 * A question already saved (from an earlier version) that the checks above would now reject, with the reason; or
 * null when it's fine. Used once to clean up the saved questions (background.js › cleanSavedQuestions).
 */
export function storedProblem(q) {
  const d = q.data || {};
  if (q.type === "tf") {
    const says = String(q.explanation || "").match(/^\W*(true|false)\b/i)?.[1];
    if (says && (says.toLowerCase() === "true") !== !!d.answer) return "true/false key contradicts its explanation";
  }
  if (q.type === "numeric" && !d.recipe?.formula) {
    const p = String(q.prompt || "");
    if (/^\W*(which|what (command|function|code|method|formula|test|model|predictor|term)\b)/i.test(p) || !/\d/.test(p)) return "a choice question written as a number question";
  }
  if ((q.type === "numeric" || q.type === "steps") && d.recipe) { const r = recipeProblem(q); if (r) return r; }
  if (q.type === "work") {
    const steps = d.steps || [];
    if (steps.some((st) => SELF_FIX.test(st.work || "") || SELF_FIX.test(st.help || ""))) return "worked solution corrects itself midway";
    if (steps.length && /\\begin\{[pbv]?matrix\}/.test(steps[steps.length - 1].work || "")) return "asks for several values (ends in a vector)";
  }
  return null;
}
