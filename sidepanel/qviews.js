// Drawing and checking the v2 question formats inside the practice window. Everything is graded here, offline.
import { h, ai } from "./core.js";
import { rich } from "../lib/rich.js";
import { filled, shownNumber, gradeMulti, gradeMatch, gradeOrder, gradeNumeric, gradePoints, gradeSteps, gradeWork } from "../lib/qtypes.js";
import { closeEnough } from "../lib/formula.js";

const LETTERS = "ABCDEFGH";
// Dropdown menus can't draw math, so show LaTeX as readable text: "$\\tau_i$" → "τ_i".
const GREEK = { alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", theta: "θ", lambda: "λ", mu: "μ", nu: "ν", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", phi: "φ", chi: "χ", omega: "ω", Sigma: "Σ", Delta: "Δ" };
const plainMath = (s) => String(s).replace(/\$([^$]*)\$/g, (m, x) => x.replace(/\\(\w+)/g, (a, w) => GREEK[w] || w).replace(/[{}]/g, "")).trim();
const shuffled = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// Per-question random setup, done once when the session starts.
export function setupV2(q) {
  const d = q.data || {};
  const o = {};
  if (d.options) o.order = shuffled(d.options.map((_, i) => i));
  if (q.type === "tf" && d.reasons?.length) o.reasonOrder = shuffled(d.reasons.map((_, i) => i));
  if (q.type === "match") o.rights = shuffled(d.pairs.map((p) => p[1]));
  if (q.type === "order") { let s = shuffled(d.steps); if (s.every((x, i) => x === d.steps[i])) s = [...s.slice(1), s[0]]; o.start = s; }
  return o;
}

/**
 * ctx: { ui (per-question state object), exam (no feedback until the end), grade(g, extra), next(), redraw(), inst (fresh numbers) }
 */
const check_ = () => { const el = h("span", { class: "fx-check", "aria-hidden": "true" }); el.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5" stroke-width="1.8" opacity=".35"/><path d="M7.5 12.4l3.1 3.1 5.9-6.4"/></svg>'; return el; };
export function drawV2(body, q, ctx) {
  const d = q.data || {}, ui = ctx.ui, inst = ctx.inst, setup = ctx.setup || {};
  const txt = (s) => rich(filled(s, inst));
  body.append(h("div", { class: "rn-q" }, txt(q.prompt)));
  // One hint per question: a nudge, never the answer. Using it counts as help (like "Stuck?").
  const hintBox = (text, key) => {
    if (!text || ctx.exam) return null;
    if (ui.hints?.[key]) return h("div", { class: "rn-hint", role: "note" }, h("b", {}, "Hint: "), txt(text));
    if (ui.done) return null;
    return h("button", { class: "hint-btn", title: "A nudge toward the idea, not the answer. Practice still counts; mastery needs a later answer without hints.",
      onclick: () => { (ui.hints ||= {})[key] = true; ctx.markHelp?.(); ctx.redraw(); } }, "Hint");
  };
  // "Reveal answer": see it and why. The question doesn't count, and comes back later in the round.
  const revealBtn = () => (ctx.reveal && !ui.done ? h("button", { class: "reveal-btn", title: "See the answer and why. This question won't count; it comes back later in this round, in different words.",
    onclick: () => { ui.done = true; ui.grade = "shown"; if (q.type === "explain") ui.checked = true; ctx.reveal(); ctx.redraw(); } }, "Reveal answer") : null);
  {
    const hb = q.type !== "steps" && q.type !== "work" ? hintBox(q.hint, "q") : null, rb = revealBtn();
    if (hb || rb) body.append(h("div", { class: "rn-helps" }, hb, rb));
  }

  const done = (g, extra = {}) => {
    ui.grade = g; ui.done = true;
    ctx.grade(g, extra);
    if (ctx.exam) return ctx.next();
    ctx.redraw();
  };
  const fb = (extra = null) => {
    if (!ui.done || ctx.exam) return;
    const g = ui.grade;
    body.append(h("div", { class: "rn-fb " + (g === "shown" ? "shown" : g === "right" ? "good" : g === "partial" ? "part" : "bad"), role: "status" },
      h("b", {}, g === "right" ? check_() : null, g === "shown" ? "Here's the answer" : g === "right" ? "Correct" : g === "partial" ? "Partly right" : "Not quite"),
      g === "shown" ? h("small", { class: "shown-note" }, "This one doesn't count. It comes back later in this round.") : null,
      extra, q.explanation ? h("div", {}, txt(q.explanation)) : null));
    body.append(h("button", { class: "btn block", "data-autofocus": true, onclick: ctx.next }, ctx.last ? "See results" : "Next", h("kbd", {}, "Enter")));
  };
  const check = (label, fn, disabled = false) => h("button", { class: "btn block", disabled, "data-check": true, onclick: fn }, label, h("kbd", {}, "Enter"));

  if (q.type === "mcq") {
    const list = h("div", { class: "rn-opts" });
    setup.order.forEach((orig, n) => {
      let cls = "rn-opt";
      if (ui.done) { if (orig === d.answer) cls += " right"; else if (orig === ui.picked) cls += " wrong"; }
      list.append(h("button", { class: cls, disabled: ui.done, "data-key": LETTERS[n], onclick: () => { ui.picked = orig; done(orig === d.answer ? "right" : "wrong", { given: d.options[orig] }); } },
        h("span", { class: "key" }, LETTERS[n]), h("span", { class: "grow" }, txt(d.options[orig]),
          ui.done && d.why?.[orig] && (orig === ui.picked || orig === d.answer) ? h("small", { class: "why" }, txt(d.why[orig])) : null)));
    });
    body.append(list);
    fb();
  }

  else if (q.type === "multi") {
    ui.sel ||= new Set();
    const list = h("div", { class: "rn-opts" });
    setup.order.forEach((orig, n) => {
      const isAns = d.answers.includes(orig), picked = ui.sel.has(orig);
      let cls = "rn-opt check" + (picked ? " picked" : "");
      if (ui.done) cls += isAns ? (picked ? " right" : " missed") : picked ? " wrong" : "";
      list.append(h("button", { class: cls, role: "checkbox", "aria-checked": picked, disabled: ui.done, "data-key": LETTERS[n],
        onclick: () => { picked ? ui.sel.delete(orig) : ui.sel.add(orig); ctx.redraw(); } },
        h("span", { class: "key box" }, picked ? "✓" : LETTERS[n]), h("span", { class: "grow" }, txt(d.options[orig]))));
    });
    body.append(h("div", { class: "hint" }, "Select all that apply."), list);
    if (!ui.done) body.append(check("Check", () => done(gradeMulti([...ui.sel], d.answers), { given: [...ui.sel].map((i) => d.options[i]).join("; ") }), !ui.sel.size));
    fb(ui.done && ui.grade !== "right" ? h("div", {}, "Green: correct ones. Dashed: correct ones you missed.") : null);
  }

  else if (q.type === "tf") {
    const row = h("div", { class: "rn-opts two" });
    [[true, "True", "T"], [false, "False", "F"]].forEach(([v, l, k]) => {
      let cls = "rn-opt";
      if (ui.tf === v) cls += " chosen";
      if (ui.done) { if (v === d.answer) cls += " right"; else if (v === ui.tf) cls += " wrong"; }
      row.append(h("button", { class: cls, disabled: ui.done || ui.tf != null, "data-key": k, onclick: () => {
        ui.tf = v;
        if (!d.reasons?.length) done(v === d.answer ? "right" : "wrong", { given: l }); else ctx.redraw();
      } }, h("span", { class: "key" }, k), h("span", {}, l)));
    });
    body.append(row);
    if (ui.tf != null && d.reasons?.length) {
      body.append(h("div", { class: "field" }, "Why?"));
      const list = h("div", { class: "rn-opts" });
      setup.reasonOrder.forEach((orig, n) => {
        let cls = "rn-opt";
        if (ui.done) { if (orig === d.reason) cls += " right"; else if (orig === ui.reason) cls += " wrong"; }
        list.append(h("button", { class: cls, disabled: ui.done, "data-key": LETTERS[n], onclick: () => {
          ui.reason = orig;
          const g = ui.tf === d.answer ? (orig === d.reason ? "right" : "partial") : "wrong";
          done(g, { given: `${ui.tf ? "True" : "False"}: ${d.reasons[orig]}` });
        } }, h("span", { class: "key" }, LETTERS[n]), h("span", {}, txt(d.reasons[orig]))));
      });
      body.append(list);
    }
    fb(ui.done && ui.tf !== d.answer ? h("div", {}, `It's ${d.answer ? "true" : "false"}.`, ui.grade === "shown" && d.reasons?.[d.reason] ? [" ", txt(d.reasons[d.reason])] : null) : null);
  }

  else if (q.type === "match") {
    ui.chosen ||= d.pairs.map(() => "");
    const grid = h("div", { class: "rn-match" });
    d.pairs.forEach(([left, right], i) => {
      const sel = h("select", { "aria-label": `Match for: ${left}`, disabled: ui.done, onchange: (e) => { ui.chosen[i] = e.target.value; ctx.redraw(); } },
        h("option", { value: "" }, "Choose…"), setup.rights.map((r) => h("option", { value: r, selected: ui.chosen[i] === r }, plainMath(r))));
      const mark = ui.done ? (ui.chosen[i] === right ? "right" : "wrong") : "";
      grid.append(h("div", { class: `rn-mrow ${mark}` }, h("div", { class: "rn-mleft" }, txt(left)), sel,
        ui.done && ui.chosen[i] !== right ? h("div", { class: "rn-mfix" }, "Answer: ", txt(right)) : null));
    });
    body.append(grid);
    if (!ui.done) body.append(check("Check", () => done(gradeMatch(ui.chosen, d.pairs), { given: ui.chosen.join("; ") }), ui.chosen.some((c) => !c)));
    fb();
  }

  else if (q.type === "order") {
    ui.cur ||= [...setup.start];
    const list = h("ol", { class: "rn-order" });
    ui.cur.forEach((step, i) => {
      const ok = ui.done ? step === d.steps[i] : null;
      list.append(h("li", { class: ok === true ? "right" : ok === false ? "wrong" : "" },
        h("span", { class: "grow" }, txt(step)),
        ui.done ? null : h("span", { class: "rn-move" },
          h("button", { class: "ghost", "aria-label": `Move "${step}" up`, disabled: i === 0, onclick: () => { [ui.cur[i - 1], ui.cur[i]] = [ui.cur[i], ui.cur[i - 1]]; ctx.redraw(); } }, "↑"),
          h("button", { class: "ghost", "aria-label": `Move "${step}" down`, disabled: i === ui.cur.length - 1, onclick: () => { [ui.cur[i + 1], ui.cur[i]] = [ui.cur[i], ui.cur[i + 1]]; ctx.redraw(); } }, "↓"))));
    });
    body.append(h("div", { class: "hint" }, "Use the arrows to put these in the right order."), list);
    if (!ui.done) body.append(check("Check", () => done(gradeOrder(ui.cur, d.steps), { given: ui.cur.join(" → ") })));
    fb(ui.done && ui.grade !== "right" ? h("ol", { class: "rn-order key" }, d.steps.map((s) => h("li", {}, txt(s)))) : null);
  }

  else if (q.type === "numeric") {
    const answer = inst ? inst.answer : d.answer;
    const input = h("input", { type: "text", inputmode: "decimal", class: "rn-num", "aria-label": "Your answer", placeholder: "Your answer", value: ui.typed || "", disabled: ui.done,
      oninput: (e) => (ui.typed = e.target.value), onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } } });
    const submit = () => { if (!String(ui.typed || "").trim()) return; done(gradeNumeric(ui.typed, answer, d.tolerance), { given: ui.typed }); };
    body.append(h("div", { class: "rn-numrow" }, input, d.unit ? h("span", { class: "muted" }, d.unit) : null));
    if (!ui.done) { body.append(check("Check", submit)); queueMicrotask(() => input.focus()); }
    fb(ui.done ? h("div", {}, "Answer: ", h("b", {}, String(shownNumber(answer, q))), d.unit ? ` ${d.unit}` : "") : null);
  }

  else if (q.type === "work") {
    // A problem worked out on paper. Plan it (which approach?), do it (Stuck? shows what to do in the next step),
    // lock in a final number; then the full solution. Stuck or a wrong plan: it counts as practiced, not locked in, today.
    const pl = ctx.exam ? null : d.plan, n = d.steps.length;
    ui.stuck ||= 0;
    const planned = !pl || ui.planPick != null || ui.done;
    const stage = (num, title, on, ...kids) => h("div", { class: "wk-stage" + (on ? " on" : " past") }, h("div", { class: "wk-label" }, h("span", { class: "wk-n" }, String(num)), title), ...kids);
    if (pl) {
      if (ui.planPick == null && !ui.done) {
        const list = h("div", { class: "rn-opts" });
        const order = (ui.planOrder ||= shuffled(pl.options.map((_, i) => i)));
        order.forEach((orig, k) => list.append(h("button", { class: "rn-opt", "data-key": LETTERS[k], onclick: () => { ui.planPick = orig; if (orig !== pl.answer) ctx.markHelp?.(); ctx.redraw(); } }, h("span", { class: "key" }, LETTERS[k]), h("span", {}, txt(pl.options[orig])))));
        body.append(stage(1, "Plan it", true, h("div", { class: "wk-ask" }, txt(pl.question)), list));
      } else {
        const ok = ui.planPick === pl.answer;
        body.append(stage(1, "Plan", false, h("div", { class: "wk-plan " + (ui.planPick == null ? "" : ok ? "right" : "wrong") },
          ui.planPick == null ? null : h("b", {}, ok ? "✓ " : "✗ "), txt(pl.options[pl.answer]),
          ui.planPick != null && !ok ? h("small", {}, "You picked: ", txt(pl.options[ui.planPick])) : null)));
      }
    }
    if (planned) {
      const input = h("input", { type: "text", inputmode: "decimal", class: "rn-num", "aria-label": "Your final answer", placeholder: "Final answer", value: ui.typed || "", disabled: ui.done,
        oninput: (e) => (ui.typed = e.target.value), onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } } });
      const submit = () => { if (!String(ui.typed || "").trim() || ui.done) return; done(gradeWork(ui.typed, d), { given: ui.typed }); };
      const round = d.decimals === 0 ? "Round to a whole number" : `Round to ${d.decimals} decimal place${d.decimals === 1 ? "" : "s"}`;
      if (!ui.done) {
        const helps = d.steps.slice(0, ui.stuck).map((st, i) => h("div", { class: "wk-help", role: "note" }, h("b", {}, `Step ${i + 1} of ${n}${st.do ? `: ` : ""}`, st.do ? txt(st.do) : null), h("div", {}, txt(st.help))));
        const stuckBtn = ctx.exam || ui.stuck >= n ? null : h("button", { class: "stuck-btn", title: "Shows what to do in the next step, not its result. Using it means this counts as practiced, not locked in, today.",
          onclick: () => { ui.stuck++; ctx.markHelp?.(); ctx.redraw(); } }, ui.stuck ? `Still stuck? Show step ${ui.stuck + 1}` : "Stuck?");
        body.append(stage(pl ? 2 : 1, ctx.exam ? "Work it out" : "Do it on paper", true,
          h("div", { class: "wk-ask muted" }, `${n} steps. Keep exact fractions as you go; round only at the end.`),
          ...helps, stuckBtn,
          h("div", { class: "rn-numrow" }, input, d.unit ? h("span", { class: "muted" }, d.unit) : null),
          h("div", { class: "wk-round" }, round + "."),
          check(ctx.exam ? "Next" : "Lock in answer", submit)));
        if (planned && !ui.focused) { ui.focused = true; queueMicrotask(() => input.focus()); }
      } else if (!ctx.exam) {
        const shownAns = Number(d.answer.toFixed(d.decimals));
        const used = ui.stuck > 0 || (pl && ui.planPick != null && ui.planPick !== pl.answer);
        fb(h("div", { class: "wk-sol" },
          ui.grade !== "shown" && ui.typed ? h("div", { class: "wk-yours" }, "Your answer: ", h("b", {}, String(ui.typed)), d.unit ? ` ${d.unit}` : "") : null,
          h("div", { class: "wk-final" }, "Answer: ", d.exact ? [txt(/\$/.test(d.exact) ? d.exact : `$${d.exact}$`), " ≈ "] : null, h("b", {}, String(shownAns)), d.unit ? ` ${d.unit}` : ""),
          ui.grade === "right" && used ? h("small", { class: "shown-note" }, "Right. Because you had help on the way, this counts as practiced today; get it without help on a later day to lock it in.") : null,
          h("div", { class: "wk-steps" }, h("div", { class: "wk-label" }, "Full solution"),
            d.steps.map((st, i) => h("div", { class: "wk-step" }, h("span", { class: "wk-n" }, String(i + 1)), h("div", { class: "grow" }, st.do ? h("b", {}, txt(st.do)) : null, h("div", { class: "wk-work" }, txt(st.work))))))));
      }
    }
  }

  else if (q.type === "error") {
    const list = h("div", { class: "rn-opts lines" });
    d.lines.forEach((line, n) => {
      let cls = "rn-opt line";
      if (ui.done) { if (n === d.wrong) cls += " wrong-line"; else if (n === ui.picked) cls += " wrong"; }
      list.append(h("button", { class: cls, disabled: ui.done, "data-key": LETTERS[n], onclick: () => { ui.picked = n; done(n === d.wrong ? "right" : "wrong", { given: `line ${n + 1}` }); } },
        h("span", { class: "key" }, String(n + 1)), h("span", { class: "grow" }, txt(line))));
    });
    body.append(h("div", { class: "hint" }, "Click the line with the mistake."), list);
    fb(ui.done && d.fix ? h("div", {}, `Line ${d.wrong + 1} should be: `, txt(d.fix)) : null);
  }

  else if (q.type === "steps") {
    // Fading in: the first steps are done for you (shown with their answers) until you've got this kind of problem.
    const given = ctx.exam ? 0 : Math.min(ctx.fade || 0, d.steps.length - 1);
    ui.step ??= given; ui.res ||= d.steps.map((_, i) => (i < given ? null : undefined));
    if (ui.grade === "shown") { ui.step = d.steps.length - 1; ui.res = ui.res.map((r) => (r === undefined ? null : r)); }
    if (d.example) body.append(h("details", { class: "rn-example", open: (ui.step === given && !ctx.exam) && !ui.done },
      h("summary", {}, "Worked example (study it, then try yours)"), h("div", {}, txt(d.example))));
    if (given && !ui.done) body.append(h("div", { class: "rn-fade-note" }, given === d.steps.length - 1 ? "The first steps are done for you this time. You finish it." : "The first steps are done for you. You do the rest."));
    d.steps.forEach((st, i) => {
      if (i > ui.step) return;
      const box = h("div", { class: "rn-step" + (i < ui.step ? " past" : "") }, h("div", { class: "rn-step-q" }, h("b", {}, `Step ${i + 1}. `), txt(st.question)));
      const ans = st.formula ? inst?.stepAnswers?.[i] : st.answer;
      const finishStep = (ok) => {
        ui.res[i] = ok;
        if (i + 1 < d.steps.length) { ui.step = i + 1; ctx.redraw(); }
        else done(gradeSteps(ui.res.filter((r) => r != null)), { given: ui.res.map((r) => (r == null ? "·" : r ? "✓" : "✗")).join(" ") });
      };
      if (i < ui.step || ui.done) {
        box.append(h("div", { class: `rn-step-a ${ui.res[i] == null ? "given" : ui.res[i] ? "right" : "wrong"}` }, ui.res[i] == null ? "" : ui.res[i] ? "✓ " : "✗ Answer: ",
          st.options ? txt(st.options[st.answer]) : String(shownNumber(ans, q))));
      } else if (st.options) {
        const list = h("div", { class: "rn-opts" });
        st.options.forEach((o, n) => list.append(h("button", { class: "rn-opt", "data-key": LETTERS[n], onclick: () => finishStep(n === st.answer) }, h("span", { class: "key" }, LETTERS[n]), h("span", {}, txt(o)))));
        box.append(list);
      } else {
        const input = h("input", { type: "text", inputmode: "decimal", class: "rn-num", "aria-label": `Step ${i + 1} answer`, placeholder: "Your answer",
          onkeydown: (e) => { if (e.key === "Enter" && e.target.value.trim()) { e.preventDefault(); finishStep(closeEnough(e.target.value, ans, st.tolerance)); } } });
        box.append(h("div", { class: "rn-numrow" }, input,
          h("button", { class: "btn small", onclick: () => input.value.trim() && finishStep(closeEnough(input.value, ans, st.tolerance)) }, "Check")));
        queueMicrotask(() => input.focus());
      }
      if (i === ui.step && !ui.done && !ctx.exam) {
        const hb = hintBox(st.hint, `s${i}`);
        box.append(h("div", { class: "rn-stephelp" }, hb, h("button", { class: "linkish", onclick: () => { ctx.markHelp?.(); finishStep(false); } }, "Show me this step")));
      }
      body.append(box);
    });
    fb();
  }

  else if (q.type === "explain") {
    if (!ui.checked) {
      const ta = h("textarea", { rows: 5, placeholder: "Explain it in your own words…", "aria-label": "Your explanation", oninput: (e) => (ui.typed = e.target.value) });
      ta.value = ui.typed || "";
      body.append(ta, check(ctx.exam ? "Next" : "Compare with the key points", () => {
        if (ctx.exam) { ctx.grade(null, { given: ui.typed || "" }); return ctx.next(); }
        ui.checked = true; ctx.redraw();
        if (ui.typed?.trim() && ai().direct) {
          ui.aiGrading = true; ctx.redraw();
          aiTicks(q, ui.typed, ctx.inst).then((t) => { if (t && !ui.done) { ui.ticks = t; ui.aiTicked = true; } }).catch(() => {}).finally(() => { ui.aiGrading = false; ctx.redraw(); });
        }
      }));
      queueMicrotask(() => ta.focus());
    } else {
      ui.ticks ||= d.points.map(() => false);
      body.append(
        ui.typed?.trim() ? h("div", { class: "rn-yours" }, h("div", { class: "meta" }, "Yours"), ui.typed) : null,
        ui.aiGrading ? h("div", { class: "meta" }, "Reading your answer…") : h("div", { class: "field" }, ui.aiTicked ? "The key points found in your answer are ticked. Change any it got wrong:" : "Tick each key point your answer covered (in any words):"),
        h("div", { class: "rn-points" }, d.points.map((p, i) => h("label", { class: "rn-point" },
          h("input", { type: "checkbox", checked: ui.ticks[i], disabled: ui.done, onchange: (e) => { ui.ticks[i] = e.target.checked; } }), h("span", {}, txt(p))))),
        h("details", { class: "rn-model", open: ui.grade === "shown" }, h("summary", {}, "Model answer"), h("div", {}, txt(d.answer))));
      if (!ui.done && !ui.aiGrading) body.append(check("Done", () => done(gradePoints(ui.ticks.filter(Boolean).length, d.points.length), { given: ui.typed || "" })));
      fb();
    }
  }
}

// Gemma reads a typed explanation and says which key points it covers (the student can change the ticks).
async function aiTicks(q, typed, inst) {
  const d = q.data;
  const { generate } = await import("../lib/gemini.js");
  const text = `A student answered a practice question. Decide which key points their answer covers. A point counts if the idea is there in any words; it does not count if it is missing, vague, or wrong.

Question: ${filled(q.prompt, inst)}

Key points:
${d.points.map((p, i) => `${i + 1}. ${p}`).join("\n")}

Student's answer:
"""${String(typed).slice(0, 4000)}"""

Reply with JSON only: {"covered":[numbers of the points covered]}`;
  const reply = (await generate([{ role: "user", parts: [{ text }] }], { kind: "small", json: true })).text;
  const m = String(reply).match(/\{[\s\S]*\}/);
  if (!m) return null;
  const nums = new Set((JSON.parse(m[0]).covered || []).map(Number));
  return d.points.map((_, i) => nums.has(i + 1));
}

// Exam mode grades written explanations at the end, by key points.
export function gradeExplainLater(body, q, r, onGraded, inst) {
  const d = q.data, ticks = d.points.map(() => false);
  body.append(h("div", { class: "rn-q" }, rich(filled(q.prompt, inst))),
    r.given?.trim() ? h("div", { class: "rn-yours" }, h("div", { class: "meta" }, "Yours"), r.given) : h("div", { class: "meta" }, "(No answer written)"),
    h("div", { class: "field" }, "Tick each key point your answer covered:"),
    h("div", { class: "rn-points" }, d.points.map((p, i) => h("label", { class: "rn-point" }, h("input", { type: "checkbox", onchange: (e) => (ticks[i] = e.target.checked) }), h("span", {}, rich(p))))),
    h("details", { class: "rn-model" }, h("summary", {}, "Model answer"), h("div", {}, rich(d.answer))),
    h("button", { class: "btn block", onclick: () => onGraded(gradePoints(ticks.filter(Boolean).length, d.points.length)) }, "Done"));
}

// Keyboard for v2: letters pick options/lines, T/F, Enter checks or goes on.
export function keyV2(e, q, ui) {
  if (e.defaultPrevented) return; // an input already handled it (e.g. Enter in a number box)
  const k = e.key;
  const runner = document.querySelector("#runner");
  if (k === "Enter") {
    const btn = ui.done ? runner.querySelector(".rn-fb ~ .btn") : runner.querySelector("[data-check]:not([disabled])");
    if (btn) { e.preventDefault(); btn.click(); }
    return;
  }
  if (ui.done || e.target.matches?.("input, textarea, select")) return;
  const key = k.length === 1 ? k.toUpperCase() : null;
  if (!key) return;
  const btn = [...runner.querySelectorAll(".rn-body [data-key]:not([disabled])")].reverse().find((b) => b.dataset.key === key);
  if (btn) { e.preventDefault(); btn.click(); }
}
