// Lecture checklist: everything testable in a lecture, slide by slide, made once by the student's AI.
// CampusPilot checks it against the lecture itself (every content slide, key terms), splits it into parts that
// follow the lecture, and tracks mastery per item. Pure functions (tested in Node).
import { repairLatexJson } from "./rich.js";
import { newTags } from "./tag.js";

const KINDS = ["definition", "formula", "assumption", "procedure", "concept", "relationship", "example", "caveat", "notation", "result"];

// ---------- the request ----------
// What counts as one item. Items are the ideas a student could be asked about; the small facts that decide whether
// an answer is right ride along as each item's "rules", so making items broader never loses them.
const SUBJECT_ITEMS = [
  [/\b(math|calc|calculus|algebra|statistic|stats?|pstat|probab|econometric|physics|phys|engineer|ece|mech|circuit|signal|finance|accounting|chem(istry)?)\b/i,
    "In this subject: each method and each formula is an item; its assumptions, conditions, units and when-to-use are its rules. A worked example is an item only when it shows a new kind of problem."],
  [/\b(cs|cse|cmpsc|comp(uter)? ?sci|programming|software|data ?sci|algorithms?|python|java)\b/i,
    "In this subject: each function, idiom or algorithm used is an item; its arguments, return values and edge cases are its rules."],
  [/\b(bio|biology|mcdb|eemb|anatomy|physiology|neuro|genetics|ecology|micro(bio)?)\b/i,
    "In this subject: each process and each structure-and-function idea is an item; its exceptions, locations, order of steps and what happens when it's blocked are its rules."],
];
const ITEM_RULES = (unit, name = "") => `What an item is:
- An item is ONE idea a student could be asked about on an exam: a definition, a method, a formula, when a method applies, a process, a cause and effect, how to interpret a result, or an example that shows something new.
- Merge: the same idea said again, an example that only illustrates an item you already listed (mention it inside that item), and recap or summary ${unit}s.
- Split: when one ${unit} teaches two things a student could get wrong separately (a formula AND when to use it; two steps of a process that are tested on their own).
- Small facts are NOT items. Put them in the item's "rules": conditions, exceptions, signs, units, special cases, wording. Nothing important may be left out: it is either an item or a rule of one.
- Skip background that isn't part of what's being taught (an anecdote, a dataset's history, logistics, motivation that is never used again). If it's on a ${unit} with nothing else, put that ${unit} in "skip". History and trivia (who developed a method, when, where it was first used) are never items or key rules.
- Everything you write must be shown in the lecture itself. Never add code, function names, formulas, numbers or facts the lecture doesn't show, even if they're true elsewhere.
- How many: usually one item for every 1 or 2 content ${unit}s. Never more than 50 for the whole lecture; if you'd have more, merge the closest ones (the smaller one becomes a rule of the other) instead of dropping anything.${(SUBJECT_ITEMS.find(([re]) => re.test(name)) || [])[1] ? `\n- ${SUBJECT_ITEMS.find(([re]) => re.test(name))[1]}` : ""}
Before you reply, check: Could a student be asked about each item on its own? Is any item really two? Is anything important only a rule when it should be an item, or missing altogether? Group the items into sections that follow the lecture.`;

export const CHECKLIST_FORMAT = `Reply with ONLY one code block tagged \`campuspilot-checklist\`, written directly in your reply (not in an artifact, canvas or file), in exactly this shape:
\`\`\`campuspilot-checklist
{"sections":[
  {"title":"<section name, in lecture order>","items":[
    {"text":"<one idea a student could be asked about, stated fully and correctly in one or two sentences>","kind":"procedure","slides":[3,4],
     "rules":[{"text":"<a small rule that belongs to this idea: a condition, exception, sign, unit, or 'use X when…'>","cue":"<a short question whose answer is that rule>","key":true}]},
    {"text":"<e.g. the formula, written in LaTeX between dollar signs>","kind":"formula","slides":[5],"rules":[]}
  ]}
],
"parts":[{"title":"<short name for a study part>","sections":[1,2]}],
"terms":[{"term":"<a key term>","def":"<what it means, in the lecture's own words, one sentence>","slide":3}],
"skip":[{"slide":1,"why":"title slide"}]}
\`\`\`
"kind" is one of: ${KINDS.join(", ")}.
"slides" are the page numbers within this file where the item is taught: the file's first page is 1, its second is 2, and so on, whatever number is printed on the slide itself (a file can start at slide 40).
"rules" are the small facts that belong to an item and decide whether an answer is right: conditions and assumptions, exceptions, "use X when…, not Y", signs, units, degrees of freedom, how to word an interpretation, the order of steps. Up to 5 per item, each one short sentence, with a "cue" (a short question whose answer is the rule). Set "key": true on the ones that most often decide exam answers, and on anything the slide itself stresses (bold, boxed, "Note", "Remember", repeated). Leave "rules" empty when an item has none.
Each "cue" asks exactly the question its rule answers (they become the two sides of a flashcard): if the rule is a formula for degrees of freedom, the cue asks for the degrees of freedom, not why the method is used.
"parts" groups the sections (numbered 1, 2, 3… in the order you listed them) into study parts. A part is what a student can learn well in one short sitting: 4 to 6 items. Keep related sections together and let small neighboring sections share a part. Every section, including the last one, is in exactly one part, in order. A typical lecture has 3 to 6 parts.
"terms" lists the lecture's key terms (the vocabulary a student must know), each with a one-sentence definition as this lecture uses it.
Math in LaTeX between dollar signs; inside the JSON, double every backslash (\\\\frac).`;

/**
 * entries: lecture entries as built by the side panel (doc, attachName…). pageCount: slides in the file (if known).
 * time: true for a recording transcript (items use "time":"mm:ss" instead of slides).
 */
export function checklistPrompt({ course, title, material, attached = [], pageCount = 0, unit = "slide" }) {
  return `# Lecture checklist: ${title}${course ? ` (${course})` : ""}

I'm studying this lecture and want to be able to do any homework or exam problem on it from my own understanding. Go through the ${attached.length ? `attached file${attached.length > 1 ? "s" : ""} (${attached.map((n) => `"${n}"`).join(", ")})` : "material below"} ${unit} by ${unit}${pageCount ? ` (all ${pageCount} ${unit}s)` : ""} and list what there is to learn, in lecture order.

${ITEM_RULES(unit, `${course || ""} ${title || ""}`)}
${unit === "cell" ? `This lecture is a Jupyter notebook. Its cells are marked "--- Cell N ---"; use those numbers in "slides". Code is part of what to learn: list the functions and methods it uses, their important arguments, what each step returns, and how to read the outputs. The data files it reads are described at the end; use them to understand the outputs.
` : ""}Every ${unit} with content must appear in some item's "slides". Put ${unit}s with nothing to learn (title, outline, references, blank) in "skip" with a short reason. Don't leave any ${unit} out silently.
Only list what this lecture actually teaches. Don't add outside material.

${CHECKLIST_FORMAT}${material ? `\n\n## Material\n${material}` : ""}`;
}

// Missing slides → ask for just those.
export function checklistFixPrompt({ title, slides, terms = {}, unit = "slide", attached = [], inChat = false }) {
  return `# Lecture checklist: ${title}, missing ${unit}s

Some ${unit}s of ${inChat ? "the lecture file I sent earlier in this chat" : attached.length ? `the attached file${attached.length > 1 ? "s" : ""}` : "the lecture"} aren't fully covered by your checklist yet: ${unit}s ${slides.join(", ")}.
${Object.keys(terms).length ? `These terms from those ${unit}s aren't covered by any item:\n${Object.entries(terms).map(([s, t]) => `- ${unit} ${s}: ${t.join(", ")}`).join("\n")}\n` : ""}
List what there is to learn on those ${unit}s that your checklist doesn't have yet (same rules: one item per idea a student could be asked about; small conditions, exceptions and units go in that item's "rules"). If a ${unit} truly has nothing to learn, put it in "skip".

${CHECKLIST_FORMAT}`;
}

// ---------- reading the reply ----------
function blockJson(text, tag) {
  const t = newTags(text);
  const at = t.indexOf("```" + tag);
  const cands = [];
  if (at >= 0) {
    const rest = t.slice(at + tag.length + 3);
    const end = rest.lastIndexOf("```");
    cands.push(end >= 0 ? rest.slice(0, end) : rest);
  }
  cands.push(t);
  for (const raw of cands) {
    const s = raw.indexOf("{"), e = raw.lastIndexOf("}");
    if (s < 0 || e < s) continue;
    const body = raw.slice(s, e + 1);
    for (const c of [repairLatexJson(body), body]) { try { return JSON.parse(c); } catch { /* next */ } }
  }
  return null;
}

const nums = (v) => [].concat(v ?? []).map((x) => (typeof x === "string" && /^\d+\s*[-–]\s*\d+$/.test(x) ? (() => { const [a, b] = x.split(/[-–]/).map(Number); return Array.from({ length: Math.min(30, b - a + 1) }, (_, i) => a + i); })() : Number(String(x).replace(/[^\d]/g, "")))).flat().filter((n) => Number.isFinite(n) && n > 0);

// An item's rules: [{ id: "2.3a", text, cue, key }] (ids are the item's id plus a letter).
const normRules = (v) => (Array.isArray(v) ? v : []).map((r) => (typeof r === "string" ? { text: r } : r || {}))
  .map((r) => ({ text: String(r.text || r.rule || "").trim().slice(0, 300), cue: String(r.cue || r.q || "").trim().slice(0, 200), key: r.key === true || r.key === "true" }))
  .filter((r) => r.text && !/^<[^>]*>$/.test(r.text)).slice(0, 6);
const nameRules = (it) => { (it.rules ||= []).forEach((r, k) => { r.id = `${it.id}${"abcdef"[k]}`; }); return it; };
/** Every rule of a checklist: [{ id, text, cue, key, item, slides }] */
// Rules the answer check found wrong (r.bad) are kept for the record but never shown or asked about.
export const goodRules = (it) => (it?.rules || []).filter((r) => !r.bad);
export const allRules = (cl) => allItems(cl).flatMap((it) => goodRules(it).map((r) => ({ ...r, item: it.id, itemText: it.text, slides: it.slides, section: it.section })));

/** Returns { sections:[{ title, items:[{ id, text, kind, slides, time, rules }] }], skip:[{ slide, why }] } with ids "1.1", "1.2", … */
export function parseChecklist(text) {
  const obj = blockJson(text, "campuspilot-checklist");
  if (!obj || !Array.isArray(obj.sections)) throw new Error("The checklist didn't come back in the right shape.");
  return normalizeChecklist(obj);
}
export function normalizeChecklist(obj, { startSection = 1 } = {}) {
  const sections = [];
  obj.sections.forEach((s) => {
    const items = (s.items || []).map((it) => ({
      text: String(it.text || it.item || "").trim().slice(0, 600),
      kind: KINDS.includes(String(it.kind).toLowerCase()) ? String(it.kind).toLowerCase() : "concept",
      slides: nums(it.slides ?? it.slide ?? it.pages),
      time: it.time ? String(it.time).trim() : null,
      rules: normRules(it.rules),
    })).filter((it) => it.text && !/^<[^>]*>$/.test(it.text));
    if (items.length) sections.push({ title: String(s.title || `Section ${sections.length + 1}`).trim().slice(0, 120), items });
  });
  sections.forEach((s, i) => s.items.forEach((it, j) => { it.id = `${i + startSection}.${j + 1}`; nameRules(it); }));
  const skip = (obj.skip || []).map((x) => ({ slide: nums(x.slide ?? x.slides)[0], why: String(x.why || x.reason || "").slice(0, 80) })).filter((x) => x.slide);
  if (!sections.length && !(obj.terms || []).length) throw new Error("The checklist came back empty.");
  // The AI's grouping of sections into study parts (section numbers as listed, 1-based). Checked in makeParts.
  const partPlan = Array.isArray(obj.parts) ? obj.parts.map((p) => ({ title: String(p.title || "").trim().slice(0, 80), sections: nums(p.sections) })).filter((p) => p.sections.length) : null;
  const terms = Array.isArray(obj.terms) ? obj.terms.map((t) => ({ term: String(t.term || "").trim().slice(0, 120), def: String(t.def || t.definition || "").trim().slice(0, 400), slide: nums(t.slide ?? t.slides)[0] || null }))
    .filter((t) => t.term && t.def && !/^<[^>]*>$/.test(t.term)) : [];
  return { sections, skip, partPlan: partPlan?.length ? partPlan : null, terms };
}

// Adds a "fill in" reply to an existing checklist (new section(s) at the end, numbered after the existing ones).
// keepOrder: when parts were already made, new sections go at the end so existing parts don't shift.
export function mergeChecklist(base, add, { keepOrder = false } = {}) {
  const start = Math.max(0, ...base.sections.flatMap((s) => s.items.map((it) => Number(it.id.split(".")[0])))) + 1;
  const extra = normalizeChecklist({ sections: add.sections.map((s) => ({ ...s, items: s.items })), skip: add.skip }, { startSection: start });
  const skip = [...base.skip];
  for (const x of extra.skip) if (!skip.some((y) => y.slide === x.slide)) skip.push(x);
  // Keep lecture order (sorted by first slide) so parts follow the lecture. Item ids never change.
  const first = (sec) => Math.min(...sec.items.flatMap((it) => it.slides), 9999);
  const sections = keepOrder ? [...base.sections, ...extra.sections] : [...base.sections, ...extra.sections].sort((a, b) => first(a) - first(b));
  const terms = [...(base.terms || [])];
  for (const t of extra.terms || []) if (!terms.some((x) => x.term.toLowerCase() === t.term.toLowerCase())) terms.push(t);
  return { ...base, sections, skip, terms };
}

export const allItems = (cl) => (cl?.sections || []).flatMap((s) => s.items.map((it) => ({ ...it, section: s.title })));

// ---------- checking it against the lecture ----------
const STOP = new Set(("the and for with from that this into over under then than when what which where while your their there these those have been being were will would should could about above below between after before also only each more most other some such very using used use " +
  "example examples slide page lecture chapter section part note notes figure table continued cont review recall today topic topics overview introduction intro summary " +
  "common mistake mistakes basics basic key idea ideas question questions problem problems week class course part").split(" "));
const words = (s) => (String(s).toLowerCase().replace(/\$[^$]*\$/g, " ").match(/[a-z][a-z-]{3,}/g) || []).filter((w) => !STOP.has(w));
// "randomize", "randomization" and "randomized" all become "random".
const stem = (w) => w.replace(/(izations?|isations?|ations?|izing|ising|ized|ised|izes|ises|ize|ise|ions?|ments?|ness|ities|ity|ies|ing|ed|es|s|ly|al)$/, "").slice(0, 7);

/**
 * pages: [{ n, text, chars }] from CampusPilot's own reading of the file (may be empty for handwritten slides).
 * Returns { contentPages, covered, missing:[n], weak:{ n: [terms] }, ok }
 */
export function checkCoverage(cl, { pageCount = 0, pages = [] } = {}) {
  const items = allItems(cl);
  const mentioned = new Set(items.flatMap((it) => it.slides));
  const skipped = new Set(cl.skip.map((x) => x.slide));
  const total = pageCount || Math.max(0, ...pages.map((p) => p.n), ...mentioned);
  // A page with real text counts as content; with no text at all (handwriting, images) we can't tell, so it counts too.
  const contentPages = [];
  for (let n = 1; n <= total; n++) {
    const p = pages.find((x) => x.n === n);
    const chars = p ? (p.text || "").replace(/\s/g, "").length : null;
    if (p && chars > 0 && chars < 25 && !mentioned.has(n)) continue; // just a page number / header
    contentPages.push(n);
  }
  const missing = contentPages.filter((n) => !mentioned.has(n) && !skipped.has(n));
  // Key terms: the page's title line and repeated words. Covered if any item on that page (or next to it) uses them.
  const weak = {};
  for (const p of pages) {
    if (!p.text || skipped.has(p.n) || missing.includes(p.n)) continue;
    const lines = p.text.split("\n").map((l) => l.trim()).filter((l) => l.length > 2);
    const title = lines[0] || "";
    const counts = {};
    words(p.text).forEach((w) => { const k = stem(w); counts[k] = (counts[k] || 0) + 1; });
    const keyTerms = [...new Set([...words(title).map(stem), ...Object.entries(counts).filter(([, c]) => c >= 3).map(([k]) => k)])].slice(0, 8);
    if (!keyTerms.length) continue;
    const near = items.filter((it) => it.slides.some((s) => Math.abs(s - p.n) <= 1)).map((it) => it.text).join(" ");
    const have = new Set(words(near).map(stem));
    const lost = keyTerms.filter((k) => !have.has(k));
    // Only flag a slide when several of its key terms appear in no item at all (wording differences are fine).
    if (lost.length >= 2 && lost.length / keyTerms.length >= 0.6) weak[p.n] = lost.slice(0, 5);
  }
  return { total, contentPages: contentPages.length, covered: contentPages.length - missing.length, missing, weak, ok: !missing.length && !Object.keys(weak).length };
}

// ---------- parts (sequential mastery) ----------
// Follows the lecture: sections stay together when they fit; big sections split; tiny ones join the next.
// Parts: the AI's own grouping when it gave one (it knows what belongs together), then evened out so no part is
// tiny or huge. Without a grouping, sections are combined in lecture order.
// A part is one sitting of about 10 minutes: 6 to 10 items.
export const PART_MIN = 3, PART_MAX = 6; // a round small enough for one quick request to cover every item
/** About how long a part takes (one question per item, a bit over a minute each), to the nearest 5 minutes. */
export const partMinutes = (p) => Math.max(5, Math.round(((p?.items?.length || 0) * 1.2) / 5) * 5);
/** Long lectures: parts are shown in sessions of up to 5 ("Session 1 of 2 · Part 2 of 5"), so each looks finishable. */
export function partPlace(parts, n) {
  const total = parts.length, at = parts.findIndex((p) => p.n === n);
  if (total === 1) return { session: 1, sessions: 1, part: 1, of: 1, label: "The whole lecture" };
  if (total <= 6 || at < 0) return { session: 1, sessions: 1, part: at + 1, of: total, label: `Part ${at + 1} of ${total}` };
  const sessions = Math.ceil(total / 5), per = Math.ceil(total / sessions);
  const session = Math.floor(at / per) + 1, first = (session - 1) * per, of = Math.min(per, total - first);
  return { session, sessions, part: at - first + 1, of, label: `Session ${session} of ${sessions} · Part ${at - first + 1} of ${of}` };
}
// A part made of several sections is named after the first, "and N more", instead of a long run-on of names.
function partTitle(title, count) {
  if (count === 1) return "The whole lecture";
  const names = title.split(" · ");
  if (title.length <= 44 || names.length < 2) return title.length > 60 ? title.slice(0, 58) + "…" : title;
  return names.length === 2 && names[0].length <= 30 ? `${names[0]} · ${names[1].length > 26 ? names[1].slice(0, 24) + "…" : names[1]}` : `${names[0].length > 38 ? names[0].slice(0, 36) + "…" : names[0]} and ${names.length - 1} more`;
}
export function makeParts(cl, { min = PART_MIN, max = PART_MAX } = {}) {
  const secs = cl.sections;
  let parts = [];
  // The checklist's own plan, kept even when it leaves a section out (often the last one): a left-out section joins
  // the part of the section just before it (or the first part). A plan that repeats or reorders sections is dropped.
  let plan = cl.partPlan;
  if (plan?.length) {
    const listed = plan.flatMap((p) => p.sections);
    const inRange = listed.every((n) => Number.isInteger(n) && n >= 1 && n <= secs.length);
    const ordered = listed.every((n, i) => i === 0 || n > listed[i - 1]);
    if (!inRange || !ordered) plan = null;
    else if (listed.length < secs.length) {
      plan = plan.map((p) => ({ ...p, sections: [...p.sections] }));
      for (let n = 1; n <= secs.length; n++) {
        if (listed.includes(n)) continue;
        const host = plan.find((p) => p.sections.includes(n - 1)) || plan.find((p) => p.sections.some((x) => x > n)) || plan[plan.length - 1];
        host.sections = [...host.sections, n].sort((x, y) => x - y);
        listed.push(n);
      }
    }
  }
  const planOk = plan && plan.flatMap((p) => p.sections).join() === secs.map((_, i) => i + 1).join();
  if (planOk) parts = plan.map((p) => ({ title: p.title || p.sections.map((n) => secs[n - 1].title).join(" · "), items: p.sections.flatMap((n) => secs[n - 1].items.map((x) => x.id)), secTitles: p.sections.map((n) => secs[n - 1].title) }));
  else {
    let cur = null;
    for (const sec of secs) {
      if (cur && cur.items.length + sec.items.length > max) { parts.push(cur); cur = null; }
      if (!cur) cur = { title: sec.title, items: [], secTitles: [] };
      else cur.title = `${cur.title} · ${sec.title}`;
      cur.items.push(...sec.items.map((x) => x.id)); cur.secTitles.push(sec.title);
      if (cur.items.length >= Math.round((min + max) / 2)) { parts.push(cur); cur = null; }
    }
    if (cur) parts.push(cur);
  }
  // Split huge parts into even chunks.
  parts = parts.flatMap((p) => {
    if (p.items.length <= max) return [p];
    const n = Math.ceil(p.items.length / max), per = Math.ceil(p.items.length / n);
    return Array.from({ length: n }, (_, i) => ({ title: `${p.title} (${i + 1} of ${n})`, items: p.items.slice(i * per, (i + 1) * per) }));
  });
  // Merge tiny parts into a neighbor (the next one, or the previous one at the end) when that stays within bounds.
  for (let i = 0; i < parts.length && parts.length > 1;) {
    const p = parts[i];
    if (p.items.length >= min) { i++; continue; }
    const j = i + 1 < parts.length ? i + 1 : i - 1;
    if (parts[j].items.length + p.items.length > max + Math.ceil(min / 2)) { i++; continue; }
    const [a, b] = j > i ? [p, parts[j]] : [parts[j], p];
    parts.splice(Math.min(i, j), 2, { title: `${a.title} · ${b.title}`, items: [...a.items, ...b.items] });
    i = Math.max(0, Math.min(i, j));
  }
  const byId = new Map(allItems(cl).map((it) => [it.id, it]));
  return parts.map((p, i, all) => {
    const slides = p.items.flatMap((id) => byId.get(id)?.slides || []);
    return { n: i + 1, title: partTitle(p.title, all.length), items: p.items,
      slides: slides.length ? [Math.min(...slides), Math.max(...slides)] : null };
  });
}

// ---------- mastery per item ----------
// stats[itemId] = [{ at, qid, ok, help }] (latest last). Mastered = right without help on two different days,
// on two different questions (versions count), and not wrong since.
const dayOf = (t) => new Date(t).toDateString();
// What "mastered" means is set per course:
//   quick: right once without help · solid (default): right without help on 2 different days, 2 different questions
//   deep: right without help on 3 different days, 3 different questions, at least one of them an "apply" question
export const MASTERY_RULES = {
  quick: { days: 1, qs: 1, apply: false },
  solid: { days: 2, qs: 2, apply: false },
  deep: { days: 3, qs: 3, apply: true },
};
export function itemLevel(hist = [], rule = "solid") {
  if (!hist.length) return "new";
  const last = hist[hist.length - 1];
  if (!last.ok) return "review";
  const r = MASTERY_RULES[rule] || MASTERY_RULES.solid;
  const clean = hist.filter((h) => h.ok && !h.help);
  const days = new Set(clean.map((h) => dayOf(h.at)));
  const qs = new Set(clean.map((h) => h.qid));
  const applied = !r.apply || clean.some((h) => h.lv === "apply");
  return clean.length && days.size >= r.days && qs.size >= r.qs && applied ? "mastered" : "learning";
}
// What the student sees: Practiced (answered right) → Locked in (right again on a later day, per the course's rule).
export const LEVEL_LABEL = { new: "Not started", learning: "Practiced", review: "Coming back", mastered: "Locked in" };

export function lectureMastery(cl, stats = {}, rule = "solid") {
  const items = allItems(cl);
  const levels = items.map((it) => itemLevel(stats[it.id], rule));
  const count = (l) => levels.filter((x) => x === l).length;
  return { total: items.length, mastered: count("mastered"), learning: count("learning"), review: count("review"), fresh: count("new") };
}

export function recordItems(stats = {}, itemIds = [], { qid, ok, help = false, at = Date.now(), lv = null }) {
  const out = { ...stats };
  for (const id of itemIds) out[id] = [...(out[id] || []), { at, qid, ok: !!ok, help: !!help, ...(lv ? { lv } : {}) }].slice(-12);
  return out;
}

// ---------- question requests ----------
const fmtItems = (list, { rules = false } = {}) => list.map((it) => `- [${it.id}] ${it.text}${it.slides?.length ? ` (slide ${it.slides.join(", ")})` : it.time ? ` (at ${it.time})` : ""}`
  + (rules ? goodRules(it).map((r) => `\n    - rule [${r.id}]${r.key ? " ★" : ""} ${r.text}`).join("") : "")).join("\n");

// Question styles that suit the subject (picked from the course and lecture names). Only a nudge: the items decide.
const SUBJECTS = [
  [/\b(math|calc|calculus|algebra|statistic|stats?|pstat|probab|econometric|physics|phys|engineer|ece|mech|circuit|signal|finance|accounting|chem(istry)?)\b/i,
    "- This is a quantitative subject: lean on worked problems. Most applying questions should be \"numeric\" (with a recipe) or \"steps\", using the lecture's notation; ask what a result means, not only what it equals."],
  [/\b(cs|cse|cmpsc|comp(uter)? ?sci|programming|software|data ?sci|algorithms?|python|java)\b/i,
    "- This is a computing subject: ask what code returns or prints, which line has the bug, putting steps of an algorithm in order, and tracing an algorithm on a small input. Keep code short (under 12 lines)."],
  [/\b(bio|biology|mcdb|eemb|anatomy|physiology|neuro|genetics|ecology|micro(bio)?)\b/i,
    "- This is a life-science subject: ask about processes in order (\"order\"), cause and effect (what happens if X is blocked), matching structures to functions (\"match\"), and reading a described experiment or graph."],
  [/\b(hist|history|poli|political|government|law|philosophy|phil|religio|ethics|soc(iology)?|anthro|gender|ethnic|classics)\b/i,
    "- This is a humanities or social-science subject: ask about arguments and evidence, comparing two thinkers or events, putting events in order, and short \"explain\" questions on why something mattered. Fewer pure-recall questions."],
  [/\b(psy|psych|psychology|communication|comm|marketing|management|business)\b/i,
    "- Ask scenario questions: a short made-up situation, then which concept, theory or finding explains it, plus questions on how a study was designed and what it shows."],
  [/\b(spanish|french|german|italian|japanese|chinese|korean|arabic|language|linguistics|ling)\b/i,
    "- This is a language or linguistics course: ask the student to apply the rule to new words or sentences (fill in the form, spot the error, translate a short phrase), not to recite the rule."],
];
export function subjectHint(name = "", notebook = false) {
  if (notebook) return "";
  const hit = SUBJECTS.find(([re]) => re.test(name));
  return hit ? `${hit[1]}\n` : "";
}

/** rulesOnly: rule ids that still have no question (a short follow-up: one question for each). */
export function partPrompt({ course, title, cl, part, partsTotal, earlier = [], attached = [], material = "", format, inChat = false, whole = false, notebook = false, rulesOnly = null, noWork = false }) {
  const byId = new Map(allItems(cl).map((it) => [it.id, it]));
  const items = part.items.map((id) => byId.get(id)).filter(Boolean);
  const procedures = items.filter((it) => it.kind === "procedure" || it.kind === "formula").length;
  const keyRules = items.flatMap((it) => goodRules(it).filter((r) => r.key));
  const anyRules = items.some((it) => goodRules(it).length);
  if (rulesOnly?.length) {
    const want = items.flatMap((it) => goodRules(it).filter((r) => rulesOnly.includes(r.id)).map((r) => ({ ...r, it })));
    return `# ${title}: Part ${part.n}, a few rules still need a question${course ? ` (${course})` : ""}

These rules from ${inChat ? "the lecture file I sent earlier in this chat" : attached.length ? `the attached lecture (${attached.map((n) => `"${n}"`).join(", ")})` : "the lecture below"} don't have a practice question yet. Write ONE question for each (multiple choice, true/false with a reason, or spot-the-mistake), where getting it right depends on that rule: build the mistake a student would make without it into the wrong options.

${want.map((r) => `- rule [${r.id}] ${r.text}\n    (belongs to item [${r.it.id}] ${r.it.text}${r.it.slides?.length ? `, slide ${r.it.slides.join(", ")}` : ""})`).join("\n")}

Tag each question with its item id in "items" and the rule id in "rules". One version each is enough.

${format}${material ? `\n\n## Lecture material\n${material}` : ""}`;
  }
  // A round is 10 to 15 minutes: about one question per item, up to 14, whatever the part's size. (Each question
  // still gets a second version, used when it comes back, so the student doesn't just remember the answer.)
  const target = Math.min(12, Math.max(6, Math.round(items.length * 1.1))) + (earlier.length ? 2 : 0);
  return `# ${title}: Part ${part.n} of ${partsTotal}${course ? ` (${course})` : ""}

I'm learning this lecture in order. Write practice questions for Part ${part.n}, "${part.title}", from ${inChat ? "the lecture file I sent earlier in this chat (the one your checklist came from)" : attached.length ? `the attached lecture (${attached.map((n) => `"${n}"`).join(", ")})` : "the lecture material below"}.

## Items in this part (every one must be tested)${anyRules ? `\nIndented under an item are its rules: the small facts that decide whether an answer is right.${keyRules.length ? " Rules marked ★ must each be tested." : ""}` : ""}
${fmtItems(items, { rules: true })}
${earlier.length ? `\n## Earlier items to mix in (2 questions total, applying them in new situations)\n${fmtItems(earlier)}\n` : ""}
## What I need
- About ${target} questions in total, no more than ${target + 2} (not counting the second versions below). Every item above must be tested by at least one of them: a question can test two or three related items (tag them all), and the items that matter most can get a second question. Use different formats.
${anyRules ? `- Rules: ${keyRules.length ? `every ★ rule must decide the answer of at least one question (${keyRules.length} here). ` : ""}The cheapest way is to build the mistake into the wrong options (for example "pooled the standard deviations although the variances clearly differ"), so one question tests the idea and its rule together. List the rule ids a question depends on in "rules", like ["${(keyRules[0] || items.find((it) => it.rules?.length)?.rules[0])?.id}"]. Rules don't add to the number of questions.\n` : ""}${procedures ? `- Exactly one "which method fits?" question: a short new situation (two or three sentences, not from the slides), then multiple choice between methods or formulas from this lecture; the explanation names the clue words in the situation that decide it. Mark it with "plan": true.\n${noWork ? "" : `- Exactly one "work" problem: an exam-style problem on this part's main method that I work out on paper, with its "plan" choice, its steps (each with "help" for when I'm stuck and the step fully worked), and a final number. It counts as one of the questions. Skip it only if nothing in this part can be worked out to a number.\n`}` : ""}- Mix of levels: about 25% recall, 35% understanding (why, compare, what if), 40% applying it to a new situation or problem.
- Make each question test the idea, not the slide's wording: new examples, new numbers, new contexts. Wrong options should be mistakes a student could really make, with a reason each one is wrong.
${subjectHint(`${course || ""} ${title || ""}`, notebook)}${notebook ? "- This lecture is a Jupyter notebook (\"slide\" means cell number). For code, ask questions CampusPilot can grade without running anything: what a line returns or prints, which function or argument does a job, putting the lines of a pipeline in order, spotting the bug, and calculations behind the code. Use the notebook's own libraries and style. When a question needs data, put a small made-up table (4 to 8 rows) in the question, shaped like the lecture's data (same kinds of columns), and ask about that table.\n" : ""}${procedures ? "- Within that total, for each method, procedure or formula: one \"steps\" problem (with a worked example first) or a calculation question as \"numeric\" with a \"recipe\" so I get fresh numbers each time.\n- Do every method exactly the way this lecture does it: the same notation and symbols, the same formulas, and the same steps in the same order as the slides. No textbook shortcuts or alternative methods the lecture doesn't use. The worked example should look like the lecture's own example, with different numbers and a different situation.\n" : ""}- Write 2 differently worded versions of each question (same "group", different wording or numbers), so I can't just memorize answers.
- Tag every question with the item ids it tests and the slide it comes from.

${format}${whole ? `\n\n## The whole lecture checklist (for context; only Part ${part.n} is needed now)\n${cl.sections.map((sec) => `### ${sec.title}\n${fmtItems(sec.items)}`).join("\n")}` : ""}${material ? `\n\n## Lecture material\n${material}` : ""}`;
}

/** Does this part have a method or formula worth an exam-style "work" problem? */
export const partHasProcedure = (cl, part) => { const byId = new Map(allItems(cl).map((it) => [it.id, it])); return part.items.some((id) => /^(procedure|formula)$/.test(byId.get(id)?.kind || "")); };
/** One exam-style problem to work out on paper, for a part with a method (written by a careful model). */
export function workPrompt({ course, title, cl, part, attached = [], material = "", format }) {
  const byId = new Map(allItems(cl).map((it) => [it.id, it]));
  const items = part.items.map((id) => byId.get(id)).filter(Boolean);
  return `# ${title}: Part ${part.n}, one exam-style problem${course ? ` (${course})` : ""}

From ${attached.length ? `the attached lecture (${attached.map((n) => `"${n}"`).join(", ")})` : "the lecture material below"}, write exactly ONE "work" problem on this part's main method: an exam-style problem I work out on paper, with its "plan" choice (the right approach and two tempting wrong ones), 2 to 6 steps (each with "help" for when I'm stuck, WITHOUT the step's result, and the step fully worked), and a final number. Do the method exactly the way this lecture does it: same notation, same formulas, same steps in the same order. New situation and new numbers, not the slides' example. Work every number out carefully and check it before you write it.

## Items in this part
${fmtItems(items, { rules: true })}

Tag it with the item ids it tests and the slide it comes from.

${format}${material ? `\n\n## Lecture material\n${material}` : ""}`;
}

export function assessmentPrompt({ course, title, items, count = 15, attached = [], material = "", format, inChat = false }) {
  return `# Assessment: ${title}${course ? ` (${course})` : ""}

Write a ${count}-question exam-style assessment on ${inChat ? "the lecture file I sent earlier in this chat" : attached.length ? `the attached lecture${attached.length > 1 ? "s" : ""}` : "the material below"}, like a real exam would ask: mostly applying ideas to new problems and situations, some "which method fits?" and "why" questions, a few recall. Word everything freshly; don't copy the slides' phrasing. Use these items (they're a random sample, not everything):
${fmtItems(items)}

One version per question (no "group" needed). Tag each question with the item ids it tests and the slide.

${format}${material ? `\n\n## Lecture material\n${material}` : ""}`;
}

// Key terms for a checklist made before terms were part of it (sent to the lecture's own chat when there is one).
export function termsPrompt({ title, inChat = false, attached = [], material = "" }) {
  return `# Key terms: ${title}

List the key terms of ${inChat ? "the lecture file I sent earlier in this chat" : attached.length ? "the attached lecture" : "the lecture below"}: the vocabulary a student must know, each with a one-sentence definition as this lecture uses it, and the slide where it's introduced. Only terms this lecture actually uses.

Reply with ONLY one code block tagged \`campuspilot-checklist\`, written directly in your reply (not in an artifact, canvas or file), in exactly this shape:
\`\`\`campuspilot-checklist
{"sections":[],"terms":[{"term":"<a key term>","def":"<what it means here, one sentence>","slide":3}]}
\`\`\`
Math in LaTeX between dollar signs; inside the JSON, double every backslash (\\\\frac).${material ? `\n\n## Lecture material\n${material}` : ""}`;
}

// ---------- long lectures, read in pieces ----------
/** Slide ranges for a long lecture: about 25 slides each (none for 35 or fewer). */
export function pieceRanges(pageCount, size = 25) {
  if (!(pageCount > 35)) return null;
  const n = Math.ceil(pageCount / size), per = Math.ceil(pageCount / n), out = [];
  for (let a = 1; a <= pageCount; a += per) out.push([a, Math.min(pageCount, a + per - 1)]);
  return out;
}
/** The extra line each piece's request gets. */
export const pieceNote = ([a, b], i, n, unit = "slide") => `\n\n## This request: ${unit}s ${a}–${b} only (part ${i + 1} of ${n})\nThe lecture is long, so it's read in parts. Cover ONLY ${unit}s ${a} to ${b} in this reply: every item taught there, with its ${unit} numbers (at most ${Math.ceil(50 / n) + 3} items for these ${unit}s; smaller facts go in "rules"). List the other ${unit}s' content in no part of this reply; skip nothing within ${a}–${b}. Reply in the same shape as always.`;
const wordSet = (s) => new Set(String(s).toLowerCase().replace(/\$[^$]*\$/g, " ").split(/[^a-z0-9]+/).filter((w) => w.length > 2));
const near = (a, b) => { const A = wordSet(a), B = wordSet(b); if (!A.size || !B.size) return a.trim() === b.trim(); let s = 0; for (const w of A) if (B.has(w)) s++; return s / Math.max(A.size, B.size) >= 0.8; };
/**
 * Joins the pieces' checklists (each a parsed reply object, in slide order) into one: sections in order, a section
 * that continues under the same title is joined, repeated items (the same idea taught again later) are dropped,
 * key terms and skipped slides are combined. Rounds are planned afterwards by makeParts.
 */
export function mergePieces(objs) {
  const sections = [], terms = [], skip = [];
  for (const o of objs) {
    for (const s of o.sections || []) {
      const title = String(s.title || "").trim();
      const items = (s.items || []).filter((it) => !sections.some((x) => x.items.some((y) => near(y.text || y.item || "", it.text || it.item || ""))));
      if (!items.length) continue;
      const last = sections[sections.length - 1];
      if (last && last.title.toLowerCase() === title.toLowerCase()) last.items.push(...items);
      else sections.push({ ...s, title, items });
    }
    for (const tm of o.terms || []) if (!terms.some((x) => String(x.term).toLowerCase() === String(tm.term).toLowerCase())) terms.push(tm);
    skip.push(...(o.skip || []));
  }
  return { sections, terms, skip };
}

/**
 * Keeps a checklist to at most `max` items without dropping anything: the two closest neighboring items in a section
 * are joined (the second becomes a rule of the first, and brings its own rules and slides along) until it fits.
 * Item and rule ids are numbered again, so this is only for a checklist no question has been written for yet.
 */
/** Drops page numbers the file doesn't have (a checklist that used the numbers printed on the slides). */
export function clampSlides(cl, pageCount) {
  if (!pageCount || !cl?.sections) return { cl, fixed: 0 };
  let fixed = 0;
  const ok = (n) => { const good = Number.isFinite(n) && n >= 1 && n <= pageCount; if (!good) fixed++; return good; };
  const out = { ...cl, sections: cl.sections.map((sec) => ({ ...sec, items: (sec.items || []).map((it) => ({ ...it, slides: (it.slides || []).filter(ok) })) })) };
  if (out.terms) out.terms = out.terms.map((t) => (t.slide != null && !ok(t.slide) ? { ...t, slide: null } : t));
  return { cl: fixed ? out : cl, fixed };
}
export function condense(cl, max = 50) {
  const count = () => cl.sections.reduce((n, sec) => n + sec.items.length, 0);
  const sim = (a, b) => { const A = wordSet(a.text), B = wordSet(b.text); if (!A.size || !B.size) return 0; let k = 0; for (const w of A) if (B.has(w)) k++; return k / Math.min(A.size, B.size); };
  let guard = 400;
  while (count() > max && guard-- > 0) {
    let best = null;
    cl.sections.forEach((sec, si) => sec.items.forEach((it, i) => {
      const nx = sec.items[i + 1]; if (!nx) return;
      // prefer near-identical ideas, then items on the same slide, then the shortest pair
      const score = sim(it, nx) + (it.slides.some((x) => nx.slides.includes(x)) ? 0.25 : 0) - (it.text.length + nx.text.length) / 4000;
      if (!best || score > best.score) best = { si, i, score };
    }));
    if (!best) break;
    const sec = cl.sections[best.si], a = sec.items[best.i], b = sec.items[best.i + 1];
    a.rules = [...(a.rules || []), { text: b.text.slice(0, 300), cue: "", key: false }, ...(b.rules || [])].slice(0, 8);
    a.slides = [...new Set([...a.slides, ...b.slides])].sort((x, y) => x - y);
    sec.items.splice(best.i + 1, 1);
  }
  cl.sections.forEach((sec, i) => sec.items.forEach((it, j) => { it.id = `${i + 1}.${j + 1}`; (it.rules || []).forEach((r, k) => { r.id = `${it.id}${"abcdefgh"[k]}`; }); }));
  return cl;
}
