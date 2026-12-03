// Practice exams: the shape of an exam (how many questions, what kinds, how long), picking questions to fit it from
// the study sets a student already has, and how ready they are for a real exam. Pure functions, tested in Node.
import { itemLevel, allItems } from "./checklist.js";
import { onePerItem, pickVersions } from "./qtypes.js";

/** Three kinds of exam question. Every question type in a study set belongs to one. */
export const CATS = ["choice", "calc", "written"];
export const CAT_LABEL = { choice: "Multiple choice", calc: "Worked problems", written: "Written answers" };
export const catOf = (q) => (q.type === "numeric" || q.type === "steps" || q.type === "work" ? "calc" : q.type === "explain" || q.type === "short" ? "written" : "choice");
/** Minutes a question of each kind takes, roughly. */
export const MINUTES = { choice: 1, calc: 2.5, written: 3 };

const clean = (mix) => {
  const m = Object.fromEntries(CATS.map((c) => [c, Math.max(0, Number(mix?.[c]) || 0)]));
  const t = CATS.reduce((a, c) => a + m[c], 0);
  return t > 0 ? Object.fromEntries(CATS.map((c) => [c, m[c] / t])) : null;
};
/** The mix a bank naturally has (used for "Mixed"). */
export function bankMix(questions) {
  const n = Object.fromEntries(CATS.map((c) => [c, 0]));
  for (const q of questions) n[catOf(q)]++;
  return clean(n) || { choice: 1, calc: 0, written: 0 };
}
/** What an AI said about a past exam, made safe: { questions, minutes, mix, style }. Null when it says nothing usable. */
export function cleanShape(o) {
  const mix = clean(o?.mix);
  if (!mix) return null;
  const questions = Math.round(Number(o.questions)) || null, minutes = Math.round(Number(o.minutes)) || null;
  return { questions: questions && questions >= 2 && questions <= 200 ? questions : null, minutes: minutes && minutes >= 5 && minutes <= 300 ? minutes : null, mix,
    style: String(o.style || "").replace(/\s+/g, " ").trim().slice(0, 140) };
}
export const perQuestion = (mix) => CATS.reduce((a, c) => a + (mix[c] || 0) * MINUTES[c], 0) || 1;
/** How many questions fit in `minutes` with this mix. A template that says its own pace (questions in minutes) wins. */
export function examCount(mix, minutes, shape = null) {
  const pace = shape?.questions && shape?.minutes ? shape.minutes / shape.questions : perQuestion(mix);
  return Math.max(3, Math.round(minutes / Math.max(0.5, pace)));
}
/** One short line a student recognizes: "Mostly worked problems, some multiple choice". */
export function mixLine(mix) {
  const parts = CATS.filter((c) => mix[c] >= 0.12).sort((a, b) => mix[b] - mix[a]);
  if (!parts.length) return "";
  const name = (c) => CAT_LABEL[c].toLowerCase(), cap = (t) => t[0].toUpperCase() + t.slice(1);
  if (mix[parts[0]] >= 0.85 || parts.length === 1) return `All ${name(parts[0])}`;
  // one kind clearly leads: "Mostly …"; otherwise name the big ones side by side
  const big = mix[parts[0]] >= 0.55 ? [parts[0]] : parts.filter((c) => mix[c] >= 0.3);
  const rest = parts.filter((c) => !big.includes(c)).map(name);
  return `${big.length === 1 ? `Mostly ${name(big[0])}` : cap(big.length > 2 ? `${big.slice(0, -1).map(name).join(", ")} and ${name(big[big.length - 1])}` : big.map(name).join(" and "))}${rest.length ? `, some ${rest.join(" and ")}` : ""}`;
}

/**
 * Picks `count` questions shaped like `mix` from groups [{ key, questions }] (one per lecture).
 * Each kind takes turns between lectures, so every lecture is on the exam; within a lecture, one question per idea,
 * ideas that are due or shaky first. Short on one kind: the others fill in. ordered: multiple choice first, then
 * worked problems, then written answers, the way a paper exam usually runs.
 */
export function pickExam(groups, { count = 20, mix = null, stats = {}, rule = "solid", ordered = false, rand = Math.random } = {}) {
  const live = groups.filter((g) => g.questions.length);
  if (!live.length) return [];
  const all = live.flatMap((g) => g.questions);
  const want = clean(mix) || bankMix(all);
  const W = { review: 0, new: 1, learning: 2, mastered: 3 };
  const pools = {};
  for (const c of CATS) pools[c] = live.map((g) => {
    const st = stats[g.key] || {};
    const mine = g.questions.filter((q) => catOf(q) === c);
    const v2 = onePerItem(pickVersions(mine.filter((q) => q.v === 2), rand), rand), old = mine.filter((q) => q.v !== 2);
    return [...v2, ...old].map((q) => ({ q, w: W[itemLevel(st[q.items?.[0]], rule)] ?? 1, r: rand() })).sort((a, b) => a.w - b.w || a.r - b.r).map((x) => x.q);
  });
  const quota = Object.fromEntries(CATS.map((c) => [c, Math.floor(count * want[c])]));
  let left = count - CATS.reduce((a, c) => a + quota[c], 0);
  for (const c of [...CATS].sort((a, b) => want[b] - want[a])) { if (left-- <= 0) break; quota[c]++; }
  const out = Object.fromEntries(CATS.map((c) => [c, []]));
  const used = new Set();
  const take = (c, n) => {
    const lists = pools[c]; let got = 0;
    for (let round = 0; got < n && lists.some((l) => l.length); round++) for (const l of lists) {
      if (got >= n) break;
      let q; while ((q = l.shift()) && used.has(q.items?.[0] ? `${q.lectureKey}|${q.items[0]}` : q.id));
      if (!q) continue;
      used.add(q.items?.[0] ? `${q.lectureKey}|${q.items[0]}` : q.id); out[c].push(q); got++;
    }
    return got;
  };
  let short = 0;
  for (const c of CATS) short += quota[c] - take(c, quota[c]);
  for (const c of [...CATS].sort((a, b) => want[b] - want[a])) if (short > 0) short -= take(c, short);
  if (ordered) return CATS.flatMap((c) => out[c]);
  const flat = CATS.flatMap((c) => out[c]);
  for (let i = flat.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [flat[i], flat[j]] = [flat[j], flat[i]]; }
  return flat;
}

/**
 * How ready for an exam: of the ideas in the lectures it covers, how many are locked in (count fully) or practiced
 * (count half). A covered lecture with no study set yet counts as an average lecture's worth of ideas not started,
 * so skipping lectures can't make the number look better.
 * lectures: [{ key }], checklists: { key: { cl } }, stats: { key: { itemId: history } }
 */
export function readiness({ lectures = [], checklists = {}, stats = {}, rule = "solid" }) {
  let locked = 0, practiced = 0, total = 0, withSet = 0;
  const per = [];
  for (const l of lectures) {
    const rec = checklists[l.key]; if (!rec?.cl) continue;
    withSet++;
    const items = allItems(rec.cl); let lk = 0, pr = 0;
    for (const it of items) { const lv = itemLevel(stats[l.key]?.[it.id], rule); if (lv === "mastered") lk++; else if (lv !== "new") pr++; }
    locked += lk; practiced += pr; total += items.length;
    per.push({ key: l.key, title: rec.lecture?.title || l.title, locked: lk, practiced: pr, total: items.length, pct: items.length ? (lk + pr / 2) / items.length : 0 });
  }
  const notSetUp = lectures.length - withSet;
  const avg = withSet ? total / withSet : 15;
  const denom = total + Math.round(notSetUp * avg);
  const pct = denom ? Math.round(((locked + practiced / 2) / denom) * 100) : 0;
  return { pct, locked, practiced, total, notSetUp, lectures: lectures.length, per, word: pct >= 85 ? "Ready" : pct >= 60 ? "Nearly there" : pct >= 30 ? "Getting there" : "Just starting" };
}

/** The weakest spots of a finished exam: lectures (or topics) with misses, lowest score first. rows: [{ t, p, n }] */
export const weakSpots = (rows, max = 3) => rows.filter((r) => r.p < 1).sort((a, b) => a.p - b.p || b.n - a.n).slice(0, max);
