// Lecture mastery: checklist → parts in lecture order → assessments. The AI writes everything once;
// CampusPilot checks coverage, runs practice offline and tracks mastery per item.
import { STUDY_TYPES } from "../lib/lecturekind.js";
import { h, $, send, state, toast, plural, courseName, rerender, ai, saveSettings, smoothBar } from "./core.js";
import { log as devlog } from "../lib/devlog.js";
import { handToAI, MAX_ATTACH_BYTES } from "./aiflow.js";
import { startSession } from "./runner.js";
import { icon } from "../lib/icons.js";
import { rich } from "../lib/rich.js";
import { instantiate, fill } from "../lib/formula.js";
import { pieceRanges, checklistPrompt, checklistFixPrompt, parseChecklist, mergeChecklist, checkCoverage, makeParts, allItems, allRules, condense, partMinutes, partPlace, itemLevel, lectureMastery, partPrompt, assessmentPrompt, LEVEL_LABEL, PART_MIN, recordItems, termsPrompt } from "../lib/checklist.js";
import { QUESTION_FORMAT, parseQuestions, normalize, toRecordsV2, recipeProblem, partSession, poolAssessment, onePerItem, pickVersions, roundMinutes } from "../lib/qtypes.js";
import { allQuestions, addQuestions, putQuestions } from "../lib/quiz.js";
import { safeFile } from "./core.js";

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
/** The blue star that marks what's locked in. */
export { star } from "../lib/icons.js";
import { star } from "../lib/icons.js";
// This course's meaning of "mastered" (Quick, Solid or Deep; set on the course's Lectures tab).
export const ruleFor = (courseId) => (state.settings.masteryLevel || {})[courseId] || "solid";
const getCL = async () => (await chrome.storage.local.get("checklists")).checklists || {};
const getStats = async () => (await chrome.storage.local.get("itemStats")).itemStats || {};
const saveCL = async (key, rec) => { const all = await getCL(); all[key] = { ...rec, at: Date.now() }; await chrome.storage.local.set({ checklists: all }); return all[key]; };
export const masteryCapable = (scope) => scope.kind === "lecture" && [...STUDY_TYPES, "Video"].includes(scope.lectures?.[0]?.type);

// ---------- the lecture itself: attach the file; text only when there is no file ----------
async function lectureMaterial(scope) {
  const l = scope.lectures[0];
  const [doc] = await send("LIBRARY_ENSURE", { courseId: scope.courseId, lectures: [l] });
  if (!doc || doc.error) throw new Error(`Couldn't read "${l.title}"${doc?.error ? `: ${doc.error}` : ""}.`);
  const files = [], attached = [];
  let unit = "slide", pageCount = 0, pages = [], text = "";
  if (doc.kind === "file") {
    const a = doc.analysis || {};
    unit = /pptx|pdf/.test(a.format || "") || /\.(pptx|pdf)$/i.test(doc.file?.name || "") ? "slide" : "page";
    pageCount = a.pageCount || 0;
    text = a.text || "";
    pages = text.split(/--- (?:Page|Slide|Sheet) (\d+) ---\n/).reduce((acc, part, i, arr) => { if (i % 2 === 1) acc.push({ n: Number(part), text: arr[i + 1] || "" }); return acc; }, []);
    // Gemini opens PDFs, slides, documents and pictures; Markdown, Quarto or HTML go as their text instead.
    const opens = /^(pdf|pptx|docx|image)$/.test(a.format || doc.format || "") || /\.(pdf|pptx|docx|png|jpe?g|webp)$/i.test(doc.file?.name || "");
    if (/^(markdown|html)$/.test(a.format || "")) unit = "slide";
    if (opens && (doc.file?.size || 0) <= MAX_ATTACH_BYTES) { const name = safeFile(doc.file.name); files.push({ url: doc.file.url, name, size: doc.file.size, id: doc.file.id, type: doc.file.type }); attached.push(name); }
  } else if (doc.kind === "deck") {
    // Slides written on the hub (Quarto, Markdown, HTML): numbered like slides, their pictures attached, the text always sent.
    unit = doc.unit === "page" ? "page" : "slide";
    text = doc.text || "";
    pageCount = doc.slides || 0;
    pages = text.split(/--- (?:Page|Slide) (\d+) ---\n/).reduce((acc, part, i, arr) => { if (i % 2 === 1) acc.push({ n: Number(part), text: arr[i + 1] || "" }); return acc; }, []);
    for (const f of doc.figures || []) files.push({ url: f.url, name: f.name, size: f.size });
    return { doc, files, attached: [], unit, pageCount, pages, material: text.slice(0, 90000) || "_(This lecture has no readable text.)_", lecture: { key: l.key, docKey: doc.key || l.doc_key || null, title: l.title, module: l.module, type: l.type, url: doc.url || l.url || null } };
  } else if (doc.kind === "notebook") {
    // A JupyterHub notebook: cells work like slides; its plots go along as pictures; the notebook text (code,
    // outputs and a description of the data it uses) is always included, since there's no original file to attach.
    unit = "cell";
    text = doc.text || "";
    pageCount = doc.cells || 0;
    pages = text.split(/--- Cell (\d+) ---\n/).reduce((acc, part, i, arr) => { if (i % 2 === 1) acc.push({ n: Number(part), text: arr[i + 1] || "" }); return acc; }, []);
    for (const f of doc.figures || []) files.push({ url: f.url, name: f.name, size: f.size });
    const material = text.slice(0, 90000);
    return { doc, files, attached: [], unit, pageCount, pages, material, lecture: { key: l.key, docKey: doc.key || l.doc_key || null, title: l.title, module: l.module, type: l.type, url: doc.url || l.url || null } };
  } else {
    text = doc.text || "";
    unit = doc.video ? "minute" : "section";
  }
  // The file is what the AI reads. Text goes along only when there's no file to attach
  // (a Canvas page, a recording's captions, or a file too big to attach).
  const backup = attached.length ? "" : text.trim() ? text.slice(0, 90000) : "_(This lecture has no readable text.)_";
  return { doc, files, attached, unit, pageCount, pages, material: backup, lecture: { key: l.key, docKey: doc.key || l.doc_key || null, title: l.title, module: l.module, type: l.type, url: doc.url || l.url || null } };
}

// How many rounds are written up front, and how far ahead of the student the next ones are kept.
const AHEAD_START = 2;

// ---------- 1. the checklist ----------
// Lectures are curated in the background (lib/curator.js). Opening one that isn't ready moves it to the front;
// "fill in" asks for just the slides its checklist missed.
const curate = (jobs, front = true) => send("CURATE_ADD", { jobs, front });
const jobFor = (scope, extra) => ({ key: scope.lectures[0].key, courseId: scope.courseId, lecture: scope.lectures[0], ...extra });
export async function buildChecklist(scope, { fix = null } = {}) {
  if (fix) return curate([jobFor(scope, { kind: "fix" })]);
  return send("CURATE_FRONT", { courseId: scope.courseId, lecture: scope.lectures[0] });
}

// The chat this lecture's checklist came from: later requests go there (the AI already has the file and the checklist).
const sameChat = (rec) => !!(rec?.chat?.url && rec.chat.provider === ai().id);
export async function rememberChat(key, chat) {
  if (!chat) return;
  const all = await getCL();
  if (!all[key] || all[key].chat?.url === chat.url) return;
  all[key] = { ...all[key], chat };
  await chrome.storage.local.set({ checklists: all });
}

export async function importChecklist(text, meta) {
  const parsed = parseChecklist(text);
  const all = await getCL();
  const prev = all[meta.lecture.key];
  // Key terms only (for a checklist made before terms were included).
  if (meta.termsOnly || (!parsed.sections.length && prev)) {
    if (!prev) throw new Error("Build the lecture checklist first.");
    const terms = [...(prev.cl.terms || [])];
    for (const t of parsed.terms) if (!terms.some((x) => x.term.toLowerCase() === t.term.toLowerCase())) terms.push(t);
    await saveCL(meta.lecture.key, { ...prev, cl: { ...prev.cl, terms }, chat: prev.chat || meta.chat || null });
    toast(`${plural(parsed.terms.length, "key term")} added. They're your flashcards for this lecture.`, { ms: 7000 });
    return all[meta.lecture.key];
  }
  if (!parsed.sections.length) throw new Error("The checklist came back empty.");
  const started = !!prev && Object.keys(prev.generated || {}).length > 0;
  // A new checklist is kept to 50 items at most (the closest ones are joined; nothing is dropped).
  const cl = meta.fix && prev ? mergeChecklist(prev.cl, parsed, { keepOrder: started }) : condense(parsed);
  // Check it against CampusPilot's own reading of the lecture.
  const [doc] = await send("LIBRARY_ENSURE", { courseId: meta.courseId, lectures: [{ ...meta.lecture, key: meta.lecture.key }] }).catch(() => [null]);
  const text2 = doc?.analysis?.text || "";
  const pages = text2.split(/--- (?:Page|Slide|Sheet) (\d+) ---\n/).reduce((acc, part, i, arr) => { if (i % 2 === 1) acc.push({ n: Number(part), text: arr[i + 1] || "" }); return acc; }, []);
  const coverage = meta.unit === "slide" || meta.unit === "page" ? checkCoverage(cl, { pageCount: meta.pageCount || doc?.analysis?.pageCount || 0, pages }) : { ok: true, missing: [], weak: {}, contentPages: 0, covered: 0 };
  const chat = meta.chat || (meta.fix ? prev?.chat : null) || null;
  let rec = await saveCL(meta.lecture.key, { cl, parts: makeParts(cl), lecture: { ...(prev?.lecture || {}), ...meta.lecture }, courseId: meta.courseId, pageCount: meta.pageCount, unit: meta.unit, coverage, generated: {}, chat });
  // Filling in an existing checklist: questions already made keep their items; parts are re-planned around them.
  if (meta.fix && started) rec = await regroupParts(meta.lecture.key);
  const n = allItems(cl).length;
  const chained = 0;
  const thin = coverage.ok ? "" : ` (${coverage.missing.length ? `${plural(coverage.missing.length, meta.unit)} missing; fill them in from the lecture menu` : "a few spots may be thin"})`;
  if (chained) toast(`Checklist saved: ${plural(n, "idea")} to learn in ${plural(rec.parts.length, "part")}${thin}. Now writing the questions for ${chained === 1 ? "the first part" : `the first ${chained} parts`}.`, { ms: 8000 });
  else toast(coverage.ok
    ? `Checklist saved: ${plural(n, "item")} in ${plural(rec.parts.length, "part")}${coverage.contentPages ? `, all ${coverage.contentPages} content ${meta.unit}s covered` : ""}.`
    : `Checklist saved (${plural(n, "item")}). ${coverage.missing.length ? `${plural(coverage.missing.length, meta.unit)} ${coverage.missing.length === 1 ? "is" : "are"} missing` : `A few ${meta.unit}s may be thin`}; fill ${coverage.missing.length === 1 ? "it" : "them"} in from the lecture menu.`, { ms: 9000 });
  return rec;
}

// Re-plans a lecture's parts (bigger parts, or after a fill-in) and moves the questions already made along:
// a question belongs to the part holding its first item. A part counts as made when all its items have questions.
export async function regroupParts(key) {
  const all = await getCL();
  const rec = all[key];
  if (!rec) return null;
  const parts = makeParts(rec.cl);
  const partOf = new Map(parts.flatMap((p) => p.items.map((id) => [id, p.n])));
  const bank = (await allQuestions(rec.courseId)).filter((q) => q.v === 2 && q.lectureKey === key && q.mode === "mastery");
  const moved = bank.filter((q) => q.items?.[0] && partOf.has(q.items[0]) && q.part !== partOf.get(q.items[0])).map((q) => ({ ...q, part: partOf.get(q.items[0]) }));
  if (moved.length) await putQuestions(moved);
  const covered = new Set(bank.flatMap((q) => q.items || []));
  const generated = {};
  for (const p of parts) {
    const missing = p.items.filter((id) => !covered.has(id));
    if (missing.length < p.items.length) generated[p.n] = { at: Date.now(), missing };
  }
  all[key] = { ...rec, parts, generated, at: Date.now() };
  await chrome.storage.local.set({ checklists: all });
  return all[key];
}

// Key terms for an older checklist: one short message in the lecture's chat (or a new chat with the file).
export async function getTerms(scope) {
  const key = scope.lectures[0].key;
  const rec = (await getCL())[key];
  if (!rec) throw new Error("Build the lecture checklist first.");
  const opts = { expect: "checklist", title: `${rec.lecture.title}: key terms`, meta: { courseId: scope.courseId, lecture: rec.lecture, unit: rec.unit, termsOnly: true } };
  const fresh = async () => { const m = await lectureMaterial(scope); return { text: termsPrompt({ title: rec.lecture.title, attached: m.attached, material: m.material }), files: m.files }; };
  if (sameChat(rec)) return handToAI(termsPrompt({ title: rec.lecture.title, inChat: true }), { ...opts, chat: { url: rec.chat.url, fallback: fresh } });
  const f = await fresh();
  await handToAI(f.text, { ...opts, files: f.files });
}

// Flashcards: the key terms from the checklists of the lectures in scope (written by the AI from the lecture itself).
export async function termCards(scope) {
  const all = await getCL();
  const out = [];
  for (const l of scope.lectures || []) {
    const rec = all[l.key];
    const mine = [];
    for (const t of rec?.cl?.terms || []) mine.push({ id: `term:${l.key}:${t.term.toLowerCase().replace(/\s+/g, " ").slice(0, 80)}`, type: "card", src: "terms",
      term: t.term, answer: t.def, prompt: t.term, slide: t.slide, courseId: scope.courseId, lectureKey: l.key, lectureTitle: rec.lecture.title, topic: rec.lecture.title });
    // The rules that decide answers are cards too: the question on the front, the rule on the back.
    for (const r of rec ? allRules(rec.cl) : []) {
      if (!r.key && !r.cue) continue;
      const front = r.cue || `A rule to remember about: ${r.itemText.length > 110 ? r.itemText.slice(0, 108) + "…" : r.itemText}`;
      mine.push({ id: `rule:${l.key}:${r.id}`, type: "card", src: "rules", keyRule: !!r.key, term: front, answer: r.text, prompt: front, slide: r.slides?.[0] || null, items: [r.item],
        courseId: scope.courseId, lectureKey: l.key, lectureTitle: rec.lecture.title, topic: rec.lecture.title });
    }
    // Key rules first (they decide answers), then terms, then the smaller rules; lecture order inside each.
    const rank = (c) => (c.src === "rules" ? (c.keyRule ? 0 : 2) : 1);
    out.push(...mine.sort((a, b) => rank(a) - rank(b) || (a.slide || 999) - (b.slide || 999)));
  }
  return { cards: out, withChecklist: (scope.lectures || []).filter((l) => all[l.key]).length, withTerms: (scope.lectures || []).filter((l) => all[l.key]?.cl?.terms?.length).length };
}

// Study guide and "Ask about this lecture": in the lecture's own chat when there is one (it already has the file
// and the checklist), otherwise a new chat with the file.
export async function lectureChatAsk(scope, what) {
  const key = scope.lectures[0].key;
  const rec = (await getCL())[key];
  const title = rec?.lecture.title || scope.lectures[0].title;
  const body = (src) => what === "guide"
    ? `# Study guide: ${title}\n\nUsing ${src}, write me a study guide: a short summary, every key idea with a simple example, the formulas and methods written exactly the way the lecture does them (same notation and steps), terms to know, and common mistakes. Point to slide numbers so I can look things up. Write it directly in your reply.`
    : `I'm studying ${title}. I'll ask you questions about ${src}. Answer using the lecture's own notation and steps, keep it short, and tell me which slide to look at. Don't give me answers to graded homework or exams; help me understand the ideas instead.\n\nMy question: `;
  const fresh = async () => {
    const m = await lectureMaterial(scope);
    const src = m.attached.length ? "the attached lecture" : "the lecture below";
    const mat = m.material ? `\n\n## Lecture material\n${m.material}\n\n` : "";
    // for questions, the student's own question goes last, where the cursor is
    const text = what === "ask" ? body(src).replace("\n\nMy question: ", `${mat || "\n\n"}My question: `) : body(src) + mat;
    return { text, files: m.files };
  };
  if (sameChat(rec)) return handToAI(body("the lecture file I sent earlier in this chat"), { title, chat: { url: rec.chat.url, fallback: fresh } });
  const f = await fresh();
  await handToAI(f.text, { title, files: f.files });
}

// "I already know this": 5 questions from a part, applying ones first. All right with no help: every item in the
// part counts as answered right today, so it only comes back for a later-day check.
async function testOut(scope, n) {
  const key = scope.lectures[0].key;
  const rec = (await getCL())[key];
  const part = rec.parts.find((p) => p.n === n);
  const bank = (await allQuestions(scope.courseId)).filter((q) => q.v === 2 && q.lectureKey === key && q.part === n && q.type !== "explain");
  const lvl = { apply: 0, understand: 1, recall: 2 };
  // About half the part's items (5 to 8 questions, one per item); only the items asked about count as learned.
  const want = Math.min(8, Math.max(5, Math.ceil(part.items.length / 2)));
  const list = onePerItem(pickVersions(bank)).sort((a, b) => (lvl[a.level] ?? 1) - (lvl[b.level] ?? 1) || Math.random() - 0.5).slice(0, want);
  if (list.length < 3) return toast("This part's questions aren't written yet. Open the part to have them made.", { error: true });
  await startSession(list, { mode: "testout", title: `${rec.lecture.title} · Part ${n}: already know it?`, versions: [], onDone: async ({ results, help }) => {
    const right = results.filter((r) => r.grade === "right" && !(help || {})[r.id]).length;
    if (right < list.length) return toast(`${right} of ${list.length} right on your own; those count. Start the part to learn the rest.`, { ms: 7000 });
    // The answers themselves were recorded as you went; nothing extra is credited for items that weren't asked.
    const asked = new Set(list.flatMap((q) => q.items || []));
    const rest = part.items.filter((id) => !asked.has(id)).length;
    toast(rest ? `Nice: ${plural(asked.size, "item")} count as ${ruleFor(scope.courseId) === "quick" ? "locked in" : "practiced"}. The other ${rest} come up when you start the part.`
      : ruleFor(scope.courseId) === "quick" ? `Part ${n} counts as locked in.` : `Part ${n} counts as practiced. It comes back on another day to lock in.`, { ms: 8000 });
  } });
}

// ---------- 2. parts ----------
export async function generatePart(scope, n, { only = null, rulesOnly = null } = {}) {
  const rec = (await getCL())[scope.lectures[0].key];
  if (!rec) return buildChecklist(scope);
  return curate([jobFor(scope, only ? { kind: "topup", n, only } : rulesOnly ? { kind: "rules", n, rulesOnly } : { kind: "part", n })]);
}

export async function importV2(text, meta) {
  const raw = parseQuestions(text);
  const qs = raw.map(normalize).filter(Boolean).filter(recipeSane); // fresh-number questions whose formula doesn't hold up are dropped
  if (!qs.length) throw new Error(raw.length ? "None of the questions that came back were complete." : "The questions didn't come back in the right shape.");
  const batch = Date.now();
  const all = await getCL();
  // Multi-lecture assessments tag items like "B2.3" (lecture B, item 2.3).
  const lectureOf = (q) => {
    if (!meta.letters) return meta.lecture;
    const L = q.items[0]?.match(/^([A-Z])/)?.[1];
    return (L && meta.letters[L]) || meta.lectures?.[0] || null;
  };
  const records = [];
  for (const q of qs) {
    const lec = lectureOf(q);
    const items = meta.letters ? q.items.map((x) => x.replace(/^[A-Z]/, "")) : q.items;
    const [r] = toRecordsV2([{ ...q, items }], { courseId: meta.courseId, lecture: lec, part: meta.part ?? null, mode: meta.mode, batch });
    // Name the topic after the checklist section ("Blocking"), so weak spots read naturally.
    const cl = lec && all[lec.key]?.cl;
    const sec = cl?.sections.find((s) => s.items.some((it) => it.id === items[0]));
    if (sec) r.topic = sec.title;
    records.push(r);
  }
  const added = await addQuestions(records);
  let note = "";
  if (meta.mode === "mastery" && meta.lecture) {
    const rec = all[meta.lecture.key];
    const part = rec?.parts.find((p) => p.n === meta.part);
    if (part) {
      const tested = new Set(records.flatMap((r) => r.items));
      // Only some items asked for (filling in, or fresh questions): the rest of the part keeps what it had.
      const missing = meta.only ? (rec.generated?.[meta.part]?.missing || []).filter((id) => !tested.has(id)) : part.items.filter((id) => !tested.has(id));
      rec.generated = { ...(rec.generated || {}), [meta.part]: { ...(rec.generated?.[meta.part] || {}), at: Date.now(), missing } };
      await saveCL(meta.lecture.key, rec);
      if (missing.length) note = ` ${plural(missing.length, "item")} still need questions (the reply may have been cut off); finish them from the lecture menu.`;
    }
  }
  state.bank = null;
  toast(`${plural(records.length, "question")} added${added < records.length ? ` (${records.length - added} already in your bank)` : ""}.${note}`, { ms: 9000 });
  // With Gemini running here: a second look at the answer keys, in the background.
  if (ai().direct) checkAnswers(qs, records, meta).catch(() => {});
  return records;
}

// ---------- double-checking answer keys ----------
// A wrong answer key teaches the wrong thing, so every new round gets a second, independent look: a different model
// (Gemma when the round is short enough, else Flash-Lite) works each question out itself, with the text of the slide
// it cites, and lists any whose marked answer is wrong or not the only right one. Those are removed (their items count
// as still needing questions). Questions with fresh numbers each time are checked by CampusPilot first (the formula
// must work for many random numbers), then sent with one worked example. Questions the student grades themselves
// (explain) aren't sent.
const CHECKABLE = new Set(["mcq", "multi", "tf", "match", "order", "error", "numeric", "steps", "work"]);
/** Does a fresh-numbers question hold up? (lib/qtypes.js › recipeProblem) */
export const recipeSane = (q) => !recipeProblem(q);
async function slideText(meta) {
  try {
    const { getDoc } = await import("../lib/library.js");
    const doc = await getDoc(meta.lecture?.docKey || meta.lecture?.key);
    const text = doc?.analysis?.text || doc?.text || "";
    const pages = {};
    text.split(/--- (?:Page|Slide|Sheet|Cell) (\d+) ---\n/).forEach((part, i, arr) => { if (i % 2 === 1) pages[Number(part)] = (arr[i + 1] || "").trim(); });
    return pages;
  } catch { return {}; }
}
async function checkAnswers(qs, records, meta) {
  const sent = qs.map((q, i) => ({ q, r: records[i], n: i + 1 })).filter((x) => x.r && CHECKABLE.has(x.q.type));
  if (!sent.length) return;
  const pages = await slideText(meta);
  const show = (q) => {
    const o = { type: q.type, question: q.prompt };
    if (q.recipe?.formula) {
      // one worked example with real numbers, computed by CampusPilot from the question's own formula
      const ex = instantiate(q.recipe);
      if (ex) { o.question = fill(q.prompt, ex.vars); o.marked_answer = Number(ex.answer.toFixed(q.recipe.decimals ?? 4)); o.note = "the numbers change each time; check the method and this answer"; }
    }
    if (q.options) o.options = q.options;
    if (q.type === "mcq") o.marked_answer = q.options?.[q.answer];
    if (q.type === "multi") o.marked_answers = (q.answers || []).map((a) => q.options?.[a]);
    if (q.type === "tf") o.marked_answer = q.answer ? "True" : "False";
    if (q.pairs) o.marked_pairs = q.pairs;
    if (q.steps && q.type !== "work") o.marked_order = q.steps;
    if (q.type === "work") { o.marked_answer = q.answer; o.rounded_to_decimals = q.decimals; o.marked_solution = (q.steps || []).map((s, i) => `${i + 1}. ${s.work}`).join("\n"); if (q.plan) o.marked_approach = q.plan.options?.[q.plan.answer]; }
    if (q.type === "error") { o.lines = q.lines; o.marked_wrong_line = (q.lines || [])[q.wrong]; o.fix = q.fix; }
    if (q.type === "numeric" && !q.recipe?.formula) { o.marked_answer = q.answer; }
    if (q.unit) o.unit = q.unit;
    if (q.type === "steps") o.marked_solution = q.example;
    const slide = q.slide && pages[q.slide];
    if (slide) o.lecture_slide = slide.slice(0, 1200);
    return o;
  };
  const text = `# Check these practice questions\n\nEach question below shows the answer its author marked as correct, and the text of the lecture slide it comes from when there is one. For each question, work it out yourself first (using the slide's own definitions and notation), then compare with the marked answer. List only the questions where the marked answer is wrong, or where more than one option is equally correct. Don't list a question just because it's hard, or because you'd word it differently.\n\nReply with ONLY this JSON (an empty list if they're all right): {"wrong":[{"n":3,"why":"<a few words>"}],"end":true}\n\n${sent.map((x) => `## Question ${x.n}\n${JSON.stringify(show(x.q))}`).join("\n\n")}`;
  const { generate } = await import("../lib/gemini.js");
  const reply = (await generate([{ role: "user", parts: [{ text }] }], { kind: "check", json: true })).text;
  const m = reply.match(/\{[\s\S]*\}/);
  if (!m) return;
  let wrong = [];
  try { wrong = (JSON.parse(m[0]).wrong || []).map((w) => Number(w.n)).filter((n) => sent.some((x) => x.n === n)); } catch { return; }
  if (!wrong.length) return;
  const bad = sent.filter((x) => wrong.includes(x.n)).map((x) => x.r);
  const { deleteQuestions } = await import("../lib/quiz.js");
  await deleteQuestions(bad.map((r) => r.id));
  // Their items need new questions: mark them so "fill in" (or the next round) covers them.
  if (meta.mode === "mastery" && meta.lecture && meta.part != null) {
    const rec = (await getCL())[meta.lecture.key];
    const still = new Set(records.filter((r) => !bad.includes(r)).flatMap((r) => r.items));
    const lost = [...new Set(bad.flatMap((r) => r.items))].filter((id) => !still.has(id));
    if (rec?.generated?.[meta.part] && lost.length) {
      rec.generated[meta.part].missing = [...new Set([...(rec.generated[meta.part].missing || []), ...lost])];
      await saveCL(meta.lecture.key, rec);
    }
  }
  state.bank = null;
  toast(`Double-checked the answers: removed ${plural(bad.length, "question")} whose answer looked wrong.`, { ms: 8000 });
  rerender();
}

export async function startPart(scope, n) {
  const key = scope.lectures[0].key;
  const rec = (await getCL())[key];
  const bank = await allQuestions(scope.courseId);
  const earlierParts = rec.parts.filter((p) => p.n < n).map((p) => p.n);
  const list = partSession(bank, { lectureKey: key, part: n, earlierParts });
  if (!list.length) return toast("This part has no questions yet.", { error: true });
  await startSession(list, { mode: "mastery", title: rec.lecture.title, versions: bank.filter((q) => q.v === 2 && q.lectureKey === key),
    place: partPlace(rec.parts, n).label, minutes: roundMinutes(list),
    next: nextUp(scope, rec, n),
    onDone: () => { ensureAhead(scope, n, ai().direct ? 2 : 1).catch(() => {}); topUp(scope).catch(() => {}); } });
  if (ai().direct) ensureAhead(scope, n, 1).catch(() => {});
}
// What the round summary offers next: the following part, when its questions are ready.
function nextUp(scope, rec, n) {
  const np = rec.parts.find((p) => p.n === n + 1);
  // The last part: nothing new to start, so say what locks these in, and offer the flashcards meanwhile.
  if (!np) return { kicker: "What's next", title: "Come back tomorrow to lock these in", label: "Meanwhile, flip through the key terms and rules", minutes: 0, button: "Flashcards",
    ready: async () => true, start: async () => (await import("./sheet.js")).openFlashcards(scope) };
  return { label: partPlace(rec.parts, np.n).label, title: np.title, minutes: partMinutes(np),
    ready: async () => (await allQuestions(scope.courseId)).some((q) => q.v === 2 && q.lectureKey === scope.lectures[0].key && q.part === np.n),
    start: () => startPart(scope, np.n) };
}
// Fresh questions before they run out: an item that isn't learned yet and has no question left you haven't seen gets
// new ones (in different words and formats), so practice never turns into remembering answers. Gemini only (it runs
// by itself); once a day per item at most.
async function topUp(scope) {
  if (!ai().direct) return;
  const key = scope.lectures[0].key;
  const rec = (await getCL())[key];
  if (!rec) return;
  const stats = (await getStats())[key] || {};
  const rule = ruleFor(scope.courseId);
  const bank = (await allQuestions(scope.courseId)).filter((q) => q.v === 2 && q.lectureKey === key);
  const { topUpAt = {} } = await chrome.storage.local.get("topUpAt");
  const day = new Date().toDateString();
  const low = allItems(rec.cl).filter((it) => {
    if (itemLevel(stats[it.id], rule) === "mastered" || topUpAt[`${key}|${it.id}`] === day) return false;
    const mine = bank.filter((q) => (q.items || []).includes(it.id));
    return mine.length > 0 && mine.every((q) => q.seen);
  });
  const byPart = new Map();
  for (const it of low) { const p = rec.parts.find((x) => x.items.includes(it.id)); if (p) { if (!byPart.has(p.n)) byPart.set(p.n, []); byPart.get(p.n).push(it.id); } }
  if (!byPart.size) return;
  await curate([...byPart].map(([n, only]) => jobFor(scope, { kind: "topup", n, only })), false);
  for (const it of low) topUpAt[`${key}|${it.id}`] = day;
  await chrome.storage.local.set({ topUpAt });
}
// The next round is written before you need it: starting a part makes sure the one after it exists, and finishing a
// round (so this is a lecture you're really on) keeps two ahead. Written in the background (lib/curator.js).
export async function ensureAhead(scope, n, ahead = 1) {
  const key = scope.lectures[0].key;
  const rec = (await getCL())[key];
  if (!rec) return 0;
  const bank = (await allQuestions(scope.courseId)).filter((q) => q.v === 2 && q.lectureKey === key);
  const todo = rec.parts.filter((p) => p.n > n && p.n <= n + ahead && !rec.generated?.[p.n] && !bank.some((q) => q.part === p.n));
  if (!todo.length) return 0;
  return curate(todo.map((p) => jobFor(scope, { kind: "part", n: p.n })));
}

// ---------- 3. assessments ----------
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export async function poolAssessmentStart(scope, { count = 15, timed = false } = {}) {
  const keys = scope.lectures.map((l) => l.key);
  const bank = await allQuestions(scope.courseId);
  const { recentAssess = [] } = await chrome.storage.local.get("recentAssess");
  const list = poolAssessment(bank, { lectureKeys: keys, count, avoid: new Set(recentAssess) });
  if (list.length < 5) return toast("Not enough questions yet. Work through a few parts of this lecture first.", { error: true, ms: 8000 });
  await chrome.storage.local.set({ recentAssess: [...list.map((q) => q.id), ...recentAssess].slice(0, 200) });
  await startSession(list, { mode: "assessment", title: `${scope.title}: assessment`, timed });
}

export async function freshAssessment(scope, { count = 15 } = {}) {
  const all = await getCL();
  const recs = scope.lectures.map((l) => all[l.key]).filter(Boolean);
  if (!recs.length) throw new Error("Build a checklist for at least one of these lectures first.");
  const multi = recs.length > 1;
  const letters = {};
  const items = [];
  recs.forEach((r, i) => {
    const L = LETTERS[i];
    letters[L] = r.lecture;
    for (const it of allItems(r.cl)) items.push({ ...it, id: multi ? `${L}${it.id}` : it.id, text: multi ? `(${r.lecture.title}) ${it.text}` : it.text });
  });
  const sample = items.sort(() => Math.random() - 0.5).slice(0, Math.min(items.length, Math.round(count * 1.4)));
  const base = { course: courseName(scope.courseId), title: scope.title, items: sample, count, format: QUESTION_FORMAT };
  const fresh = async () => {
    if (recs.length > 1) return { text: assessmentPrompt(base), files: [] };
    const m = await lectureMaterial({ ...scope, lectures: [scope.lectures.find((l) => l.key === recs[0].lecture.key)] });
    return { text: assessmentPrompt({ ...base, attached: m.attached, material: m.material }), files: m.files };
  };
  const opts = { expect: "quiz", title: `${scope.title}: fresh assessment`,
    meta: { v2: true, courseId: scope.courseId, mode: "assessment", lecture: recs[0].lecture, lectures: recs.map((r) => r.lecture), letters: multi ? letters : null, startAfter: true, scopeTitle: scope.title } };
  if (!multi && sameChat(recs[0])) return handToAI(assessmentPrompt({ ...base, inChat: true }), { ...opts, chat: { url: recs[0].chat.url, fallback: fresh } });
  const f = await fresh();
  await handToAI(f.text, { ...opts, files: f.files });
}

// ---------- the lecture menu section ----------
// ---------- a lecture whose practice isn't ready yet ----------
// One line and a real progress bar (from the background's own progress: reading the lecture, writing the first
// round, checking it). Opening it moves the lecture to the front. When it's ready, the sheet shows the study set.
export function curatingView(scope, { onReady = null } = {}) {
  const key = scope.lectures[0].key;
  const fill = h("i", { style: "width:3%" });
  const line = h("b", {}, "Curating your practice…");
  const sub = h("small", { class: "muted" });
  const fix = h("div", { class: "cur-fix" });
  const bar = h("div", { class: "cur-bar", role: "progressbar", "aria-label": "Curating your practice" }, fill);
  const el = h("div", { class: "curating", role: "status", "aria-live": "polite" }, line, bar, sub, fix);
  const moving = smoothBar(fill, { start: 0.02, remember: key });
  const front = () => send("CURATE_FRONT", { courseId: scope.courseId, lecture: scope.lectures[0] }).then(answer).catch((e) => devlog("curating", "couldn't reach the background", { error: e.message }));
  let stopped = false; // a blocker is on screen: the bar stays hidden until it's fixed
  // Something only the student can fix: say what, with the one button that fixes it (never an endless bar).
  const stop = (text, label, run) => {
    if (stopped && line.textContent === text) return;
    stopped = true; bar.hidden = true; line.textContent = text; sub.textContent = "";
    fix.replaceChildren(label ? h("button", { class: "btn small", onclick: async () => { await run(); } }, label) : "");
    devlog("curating", `${key}: stopped`, { text });
  };
  const resume = () => { stopped = false; bar.hidden = false; line.textContent = "Curating your practice…"; fix.replaceChildren(); front(); };
  const setup = async () => (await import("./aisetup.js")).openAiSetup();
  function answer(r) {
    devlog("curating", `${key}: background answered`, r);
    if (!r) return;
    if (r.ready) { moving.finish(); setTimeout(() => onReady?.(), 450); return; }
    if (r.off === "terms") return stop("Accept the Terms of Use to start curating.", "Read and accept", async () => {
      const { termsOfUse } = await import("./terms.js");
      const dlg = h("dialog", { class: "sheet ai-pick ai-setup", "aria-label": "Terms of Use" }); document.body.append(dlg);
      dlg.addEventListener("close", () => dlg.remove());
      dlg.replaceChildren(termsOfUse({ onAccept: async () => { await saveSettings({ termsAccepted: Date.now() }); dlg.close(); resume(); }, onClose: () => dlg.close() }));
      dlg.showModal();
    });
    if (r.off === "paused") return stop("Curating is paused.", "Turn it back on", async () => { await saveSettings({ curatePaused: false }); resume(); });
    if (r.off === "no key" || /^provider/.test(r.off || "")) return stop("Practice isn't turned on yet.", "Turn on practice", setup);
    if (r.blocked || /^(key check failed|blocked)/.test(r.off || "")) return showBlocked(r.blocked || { why: r.off });
    if (r.off) return stop(`Curating can't start: ${r.off}.`, "Try again", resume);
  }
  const showBlocked = (b) => stop(b.kind === "region" ? "Google doesn't offer this in your country yet." : "The connection to Google stopped working.", "Reconnect", setup);
  const paint = async (st) => {
    if (stopped) return;
    moving.set(Math.max(0.03, Math.min(1, st?.p || 0)));
    if (st?.stage === "failed") {
      line.textContent = "This lecture couldn't be curated.";
      const why = st.why && !/^Google said/.test(st.why) ? `${String(st.why).replace(/\.?$/, ".")} ` : "";
      sub.replaceChildren(why, h("button", { class: "linkish", onclick: () => { line.textContent = "Curating your practice…"; sub.replaceChildren(); front(); } }, "Try again"));
      return;
    }
    // today's curating allowance is used up: say when it continues (rare: some is always kept for lectures you open)
    const { curateWait = {} } = await chrome.storage.local.get("curateWait");
    const { googleDay } = await import("../lib/gemini.js");
    if (stopped) return; // a blocker went up while this was reading
    const waiting = curateWait.careful === googleDay() && (!st || st.stage === "queued");
    sub.textContent = waiting ? `Today's curating is used up. This lecture is first in line when it resets at ${resetTime()}.`
      : st?.stage === "working" && st.step ? `${st.step}…`
      : !st || st.stage === "queued" ? "Starting…" : "";
  };
  chrome.storage.local.get(["curateStatus", "curateBlocked"]).then(({ curateStatus = {}, curateBlocked }) => {
    if (curateBlocked) return showBlocked(curateBlocked);
    if (curateStatus[key]?.p && curateStatus[key].stage !== "failed") moving.jump(curateStatus[key].p); // never below the real progress
    paint(curateStatus[key]);
  });
  const on = (ch, area) => {
    if (area !== "local") return;
    if (!el.isConnected) { chrome.storage.onChanged.removeListener(on); return; }
    if (ch.curateBlocked) { if (ch.curateBlocked.newValue) showBlocked(ch.curateBlocked.newValue); else if (stopped) resume(); }
    if (ch.curateStatus) {
      const st = ch.curateStatus.newValue?.[key];
      paint(st);
      if (st?.stage === "ready") { chrome.storage.onChanged.removeListener(on); moving.finish(); setTimeout(() => onReady?.(), 550); }
    }
  };
  chrome.storage.onChanged.addListener(on);
  devlog("curating", `${key}: progress shown`, { title: scope.lectures[0].title });
  front();
  return el;
}
/** When Google's free day resets (midnight Pacific), in the student's own time. */
export function resetTime(now = new Date()) {
  const pt = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const midnight = new Date(pt); midnight.setHours(24, 0, 0, 0);
  const at = new Date(now.getTime() + (midnight - pt));
  return at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export async function masterySection(scope, { tile, run }) {
  const key = scope.lectures[0].key;
  const rec = (await getCL())[key];
  if (!rec || rec.ready === false) {
    if (!ai().direct) {
      const { openAiSetup } = await import("./aisetup.js");
      return h("div", { class: "sheet-sec set" },
        h("button", { class: "btn block set-start", onclick: () => openAiSetup() }, icon("spark", 18), "Turn on practice"),
        h("p", { class: "hint", style: "margin:8px 0 0" }, "Every lecture gets practice, flashcards and a test, curated for you."));
    }
    return h("div", { class: "sheet-sec set" }, curatingView(scope, { onReady: async () => { if ($("#sheet").open && state.sheetScope?.lectures?.[0]?.key === key) (await import("./sheet.js")).openSheet(scope); } }),
      h("div", { class: "set-modes off", "aria-hidden": "true" }, ["Learn", "Flashcards", "Test"].map((x, i) => h("span", { class: "mode-btn" }, icon(["play", "cards", "timer"][i], 20), h("b", {}, x)))));
  }
  if (!rec.lecture.docKey && scope.lectures[0].doc_key) { rec.lecture.docKey = scope.lectures[0].doc_key; await saveCL(key, rec); }
  const stats = (await getStats())[key] || {};
  const rule = ruleFor(scope.courseId);
  const m = lectureMastery(rec.cl, stats, rule);
  const fewer = makeParts(rec.cl).length;
  const canRegroup = fewer < rec.parts.length && (rec.parts.length > 8 || rec.parts.some((p) => p.items.length < PART_MIN));
  const bank = (await allQuestions(scope.courseId)).filter((q) => q.v === 2 && q.lectureKey === key);
  const cov = rec.coverage || { ok: true, missing: [], weak: {} };
  const weakSlides = Object.keys(cov.weak || {}).map(Number);
  const { curateJobs = [] } = await chrome.storage.local.get("curateJobs");
  const queued = new Set(curateJobs.filter((j) => j.key === key).map((j) => `${j.kind}:${j.key}:${j.n ?? ""}`));
  const nextToMake = rec.parts.find((p) => !rec.generated?.[p.n]);
  const partRow = (p) => {
    const its = p.items;
    const lv = its.map((id) => itemLevel(stats[id], rule));
    const mastered = lv.filter((x) => x === "mastered").length;
    const gen = rec.generated?.[p.n];
    const has = bank.some((q) => q.part === p.n);
    const learned = lv.every((x) => x === "learning" || x === "mastered") && mastered < its.length;
    const status = !gen && !has ? (queued.has(`part:${key}:${p.n}`) ? "Curating…" : "Curated when you get here") : mastered === its.length ? "Locked in"
      : learned ? `Practiced · comes back ${rule === "deep" ? "on other days" : "another day"} to lock in${mastered ? ` (${mastered}/${its.length} locked in)` : ""}`
      : lv.some((x) => x !== "new") ? `${mastered}/${its.length} locked in` : "Ready";
    const range = p.slides ? ` · slides ${p.slides[0]}${p.slides[1] !== p.slides[0] ? `–${p.slides[1]}` : ""}` : "";
    return h("div", { class: "part-row" },
      h("span", { class: `part-n ${mastered === its.length ? "done" : ""}` }, mastered === its.length ? icon("check", 14) : String(p.n)),
      h("span", { class: "grow" }, h("b", {}, p.title), h("small", {}, `About ${minsOf(p)} min${range} · ${status}`),
        gen?.missing?.length ? h("button", { class: "linkish part-fix", onclick: run(() => generatePart(scope, p.n, { only: gen.missing })) }, `Finish ${plural(gen.missing.length, "missing item")}`) : null),
      has && lv.every((x) => x === "new") ? h("button", { class: "btn small soft", title: "A quick check on about half of this part. Every idea you get right without help counts as practiced; the rest come up when you start the part.", onclick: run(() => testOut(scope, p.n)) }, "I know this") : null,
      has ? h("button", { class: "btn small", onclick: run(() => startPart(scope, p.n)) }, mastered === its.length ? "Review" : lv.some((x) => x !== "new") ? "Continue" : "Start")
        : queued.has(`part:${key}:${p.n}`) ? h("button", { class: "btn small soft", disabled: true }, "Curating…")
        : p === nextToMake ? h("button", { class: "btn small soft", onclick: run(() => generatePart(scope, p.n)) }, "Curate now")
        : h("button", { class: "btn small soft", disabled: true, title: "Each part builds on the one before it" }, "Later"));
  };
  // ----- the study set: progress, three things to do (Learn, Flashcards, Test), what you'll learn, and More -----
  const lvAll = rec.cl.sections.flatMap((sec) => sec.items).map((it) => itemLevel(stats[it.id], rule));
  const nLearned = lvAll.filter((x) => x === "mastered").length, nNew = lvAll.filter((x) => x === "new").length, nLearning = lvAll.length - nLearned - nNew;
  const partDone = (p) => p.items.every((id) => itemLevel(stats[id], rule) === "mastered");
  const hasQs = (p) => bank.some((q) => q.part === p.n);
  // from the part's real questions once they exist (a problem worked on paper takes longer than a quick check)
  const minsOf = (p) => (hasQs(p) ? roundMinutes(partSession(bank, { lectureKey: key, part: p.n, earlierParts: [] })) : partMinutes(p));
  const cur = rec.parts.find((p) => !partDone(p)) || null; // the round Learn continues with
  const makePart = async (p) => { await generatePart(scope, p.n); toast(`Curating ${partPlace(rec.parts, p.n).label}. It's ready in a minute or two.`, { ms: 6000 }); };
  const place = cur ? `${partPlace(rec.parts, cur.n).label} · about ${minsOf(cur)} min` : "";
  const learnSub = !cur ? "All locked in. Go again to keep it fresh." : hasQs(cur) ? place : `${place} · curating its questions`;
  const learn = () => (!cur ? startPart(scope, rec.parts[Math.floor(Math.random() * rec.parts.length)].n) : hasQs(cur) ? startPart(scope, cur.n) : makePart(cur));
  const mode = (ico, title, sub, fn, { primary = false, disabled = false } = {}) =>
    h("button", { class: "mode-btn" + (primary ? " primary" : ""), disabled, title: sub, onclick: run(fn) }, icon(ico, 20), h("b", {}, title), h("small", {}, sub));
  const flash = async () => { const { openFlashcards } = await import("./sheet.js"); return openFlashcards(scope); };
  const nRules = allRules(rec.cl).length;
  const openReview = () => chrome.tabs.create({ url: chrome.runtime.getURL(`viewer/review.html?key=${encodeURIComponent(key)}`) });
  const more = h("details", { class: "set-more" }, h("summary", {}, "More"),
    tile("layers", "Review sheet", `Every term${nRules ? " and rule" : ""} of this lecture on one page, to read or print`, openReview),
    tile("book", "Study guide", "A summary, key ideas and examples", () => lectureChatAsk(scope, "guide")),
    tile("pen", "Ask about this lecture", "A chat that already has this lecture, for your own questions", () => lectureChatAsk(scope, "ask")),
    tile("spark", "New test", "Brand-new questions on a random sample of the lecture", () => freshAssessment(scope, { count: 15 })),
    scope.lectures?.some((l) => l.type === "File" || l.type === "Page") ? tile("download", "Download the slides", "One zip in Downloads › CampusPilot", async () => { const { downloadLecture } = await import("./sheet.js"); return downloadLecture(scope); }) : null,
    h("details", { class: "topic-more" }, h("summary", {}, `All ${plural(rec.parts.length, "part")}`),
      canRegroup ? h("div", { class: "note" }, `${plural(rec.parts.length, "part")} is a lot for one lecture. `,
        h("button", { class: "linkish", onclick: run(async () => { await regroupParts(key); toast(`Now ${plural(fewer, "part")}. Your questions and progress stay.`); }) }, `Combine into ${fewer} bigger parts`)) : null,
      h("div", { class: "part-list" }, rec.parts.map(partRow))),
    null);
  return h("div", { class: "sheet-sec set" },
    h("div", { class: "set-prog" },
      // Lead with what's been done: locked in once anything is, practiced until then.
      h("div", { class: "set-prog-top" }, !nLearned && !nLearning ? h("b", {}, `${plural(lvAll.length, "idea")} to learn`) : nLearned || !nLearning ? h("b", { class: "locked-count" }, star(), `${nLearned} of ${lvAll.length} locked in`) : h("b", { class: "practiced-count" }, icon("check", 15), `${nLearning} of ${lvAll.length} practiced`),
        h("span", { class: "meta" }, !nLearned && !nLearning ? `in ${plural(rec.parts.length, "part")}` : nLearned || !nLearning ? [nLearning ? `${nLearning} practiced` : "", nNew ? `${nNew} not started` : ""].filter(Boolean).join(" · ") : nNew ? `${nNew} not started` : "Right again tomorrow locks them in")),
      h("div", { class: "set-bar", role: "img", "aria-label": `${nLearned} locked in, ${nLearning} practiced, ${nNew} not started` },
        h("i", { class: "done", style: `width:${lvAll.length ? (nLearned / lvAll.length) * 100 : 0}%` }), h("i", { class: "going", style: `width:${lvAll.length ? (nLearning / lvAll.length) * 100 : 0}%` })),
      h("div", { class: "set-legend" }, h("span", { class: "lv-learning" }, h("span", { class: "cl-dot" }), "Practiced: right once"), h("span", { class: "lv-mastered" }, star(11), "Locked in: right again another day"))),
    h("div", { class: "set-modes" },
      mode("play", cur && lvAll.some((x) => x !== "new") ? "Keep learning" : cur ? "Learn" : "Review", learnSub, learn, { primary: true }),
      mode("cards", "Flashcards", nRules ? "Key terms and rules" : "Key terms", flash),
      mode("timer", "Test", bank.length >= 5 ? "15 questions, results at the end" : "After your first Learn round", () => poolAssessmentStart(scope, { count: 15, timed: false }), { disabled: bank.length < 5 })),
    !cov.ok && !cov.fixed ? h("div", { class: "note warn" },
      cov.missing.length ? `${cov.missing.length === 1 ? `${cap(rec.unit)} ${cov.missing[0]} isn't` : `${plural(cov.missing.length, rec.unit)} aren't`} covered yet. ` : "",
      weakSlides.length ? `${plural(weakSlides.length, rec.unit)} may be thin. ` : "",
      h("button", { class: "linkish", onclick: run(() => buildChecklist(scope, { fix: true })) }, "Fill them in")) : null,
    h("div", { class: "sheet-label", style: "margin-top:12px" }, "What you'll learn", h("span", {}, plural(lvAll.length, "idea"))),
    h("div", { class: "set-items" }, rec.cl.sections.map((sec) => h("div", { class: "cl-sec" }, h("b", {}, sec.title),
      h("ul", { class: "cl-items" }, sec.items.map((it) => {
        const lv = itemLevel(stats[it.id], rule);
        return h("li", { class: `lv-${lv === "review" ? "learning" : lv}` }, h("span", { class: "cl-dot", title: LEVEL_LABEL[lv] }),
          h("span", { class: "grow" }, rich(it.text),
            it.rules?.some((r) => !r.bad) ? h("ul", { class: "cl-rules" }, it.rules.filter((r) => !r.bad).map((r) => h("li", { class: r.key ? "key" : "", title: r.key ? "A rule that often decides the answer: always tested" : "" }, rich(r.text)))) : null),
          it.slides.length ? h("small", {}, `${rec.unit === "cell" ? "cell" : "slide"} ${it.slides.join(", ")}`) : null);
      }))))),
    more);
}

// ---------- mixed review (within one course) ----------
// Ideas you've already practiced, from different lectures of this course, mixed together: telling them apart is the
// practice. Ones that are due to come back go first; "which method fits?" questions are preferred where they exist.
export function mixedPick(bank, { lectureKeys, stats, rule, count = 12, rand = Math.random }) {
  const byItem = new Map();
  for (const q of bank) {
    if (q.v !== 2 || !lectureKeys.includes(q.lectureKey) || !q.items?.length) continue;
    const lv = itemLevel(stats[q.lectureKey]?.[q.items[0]], rule);
    if (lv === "new") continue;
    const k = `${q.lectureKey}|${q.items[0]}`;
    if (!byItem.has(k)) byItem.set(k, { key: q.lectureKey, lv, last: Math.max(0, ...(stats[q.lectureKey][q.items[0]] || []).map((x) => x.at || 0)), qs: [] });
    byItem.get(k).qs.push(q);
  }
  const W = { review: 0, learning: 1, mastered: 2 };
  const perLecture = new Map();
  for (const it of [...byItem.values()].sort((a, b) => W[a.lv] - W[b.lv] || a.last - b.last)) { if (!perLecture.has(it.key)) perLecture.set(it.key, []); perLecture.get(it.key).push(it); }
  // one from each lecture in turn, so two in a row are rarely from the same one
  const out = [], used = new Set(), lists = [...perLecture.values()];
  for (let round = 0; out.length < count && lists.some((l) => l[round]); round++) for (const l of lists) {
    const it = l[round]; if (!it || out.length >= count) continue;
    const q = [...it.qs].sort((a, b) => (!!b.plan - !!a.plan) || (a.seen || 0) - (b.seen || 0) || rand() - 0.5).find((x) => !used.has(x.group || x.id));
    if (q) { out.push(q); used.add(q.group || q.id); }
  }
  return { list: out, lectures: perLecture.size };
}
export async function mixedReview(scope) {
  const all = await getCL();
  const keys = scope.lectures.map((l) => l.key).filter((k) => all[k]);
  const bank = await allQuestions(scope.courseId);
  const { list } = mixedPick(bank, { lectureKeys: keys, stats: await getStats(), rule: ruleFor(scope.courseId) });
  if (list.length < 4) return toast("Mixed review uses ideas you've already practiced. Do a Learn round in a couple of lectures first.", { ms: 7000 });
  await startSession(list, { mode: "mixed", title: `${scope.title}: mixed review`, minutes: Math.max(5, Math.round((list.length * 1.2) / 5) * 5), versions: bank.filter((q) => q.v === 2 && keys.includes(q.lectureKey)) });
}

// ---------- this week (Home) ----------
/** What this week's practice earned, across courses: ideas locked in, ideas practiced, in how many classes, and on
 *  which days (so a class-day streak can be built on it later). The week starts Monday. */
export async function weekProgress({ hidden = [], start = null, end = Infinity } = {}) {
  const now = new Date(); start ??= new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7)).getTime();
  const [all, stats] = [await getCL(), await getStats()];
  const out = { locked: 0, practiced: 0, courses: new Set(), days: new Set(), start };
  for (const [key, items] of Object.entries(stats)) {
    const rec = all[key]; if (!rec || hidden.includes(rec.courseId)) continue;
    const rule = ruleFor(rec.courseId);
    for (const hist of Object.values(items || {})) {
      const recent = (hist || []).filter((x) => x.at >= start && x.at < end); if (!recent.length) continue;
      recent.forEach((x) => out.days.add(new Date(x.at).toDateString()));
      const was = itemLevel(hist.filter((x) => x.at < start), rule), is = itemLevel(hist.filter((x) => x.at < end), rule);
      if (is === "mastered" && was !== "mastered") { out.locked++; out.courses.add(rec.courseId); }
      else if (is !== "new" && was === "new") { out.practiced++; out.courses.add(rec.courseId); }
    }
  }
  return out;
}

// Module / course: assessments across lectures that have checklists.
export async function multiSection(scope, { tile }) {
  const all = await getCL();
  const withCL = scope.lectures.filter((l) => all[l.key]);
  if (!withCL.length) return null;
  const stats = await getStats();
  const rows = withCL.map((l) => { const mm = lectureMastery(all[l.key].cl, stats[l.key] || {}, ruleFor(scope.courseId)); return h("div", { class: "topic-row" }, h("span", { class: "grow" }, l.title), h("span", { class: "meter" }, h("i", { style: `width:${mm.total ? Math.round((mm.mastered / mm.total) * 100) : 0}%` })), h("small", {}, `${mm.mastered}/${mm.total}`)); });
  const sub = { ...scope, lectures: withCL };
  const practicedIn = withCL.filter((l) => Object.values(stats[l.key] || {}).some((hh) => hh?.length)).length;
  return h("div", { class: "sheet-sec" }, h("div", { class: "sheet-label" }, "Lecture mastery", h("span", {}, plural(withCL.length, "lecture"))),
    ...rows,
    practicedIn >= 2 ? tile("shuffle", "Mixed review", "About 10 min: ideas you've practiced, from different lectures, mixed together", () => mixedReview(sub)) : null,
    tile("timer", "Assessment across these lectures", "20 mixed questions from your banks; results at the end", () => poolAssessmentStart(sub, { count: 20 })),
    tile("spark", "Fresh assessment", "Brand-new mixed questions across these lectures", () => freshAssessment(sub, { count: 20 })));
}
