// Requests the student starts, run right here with their own key: the progress line, the result added by itself,
// and plain words when something goes wrong. (Lecture practice is curated in the background: lib/curator.js.)
import { h, $, state, toast, rerender, views, copyText, plural } from "./core.js";
import { icon } from "../lib/icons.js";
import { rich } from "../lib/rich.js";
import { getKey, generate, fileParts, GeminiError } from "../lib/gemini.js";
import { replyProgress, redoPrompt } from "../lib/finished.js";

const PENDING_KEY = "aiPending";
// The reply is plain JSON; this says which shape (the request shows it inside a code block).
const JSON_ONLY = "Reply with JSON only: no code fences and nothing before or after it. Use exactly the shape the request shows inside its code block. For practice questions, reply {\"questions\":[ one object per question, in the shape shown ], \"end\": true} instead of one object per line.";
const TAGS = { quiz: "campuspilot-quiz", checklist: "campuspilot-checklist", weights: "campuspilot-weights", schedule: "campuspilot-schedule", sizes: "campuspilot-sizes", priorities: "campuspilot-priorities" };

let running = null; // { ctl, seq }
let seq = 0;

/**
 * Runs a request that expects a result (questions, a plan, class times…), with a slim progress line; the result is
 * added by itself.
 */
export async function runDirect(engine, { text, files = [], expect, meta, title }, { importReply }) {
  const my = ++seq;
  running?.ctl.abort();
  const ctl = new AbortController();
  running = { ctl, seq: my };
  state.pending = { expect, meta, title, at: Date.now(), tabId: null, provider: engine, direct: engine, request: { text, files } };
  state.imported = null;
  state.watch = { phase: "thinking", got: 0, total: 0 };
  await chrome.storage.local.set({ [PENDING_KEY]: state.pending });
  views.banner?.();
  const onText = (t) => {
    if (my !== seq) return;
    const prog = replyProgress(expect, t);
    setWatch({ ...state.watch, phase: "writing", got: prog.got, total: prog.total, note: null });
  };
  const onStatus = () => {};
  const started = Date.now();
  state.watch.started = started;
  const tick = setInterval(() => { if (my !== seq || !state.pending?.direct) return clearInterval(tick); views.paintWatch?.(); }, 1000);
  try {
    let reply;
    {
      const key = (await getKey())?.key;
      const parts = [...(await fileParts(files, key, { signal: ctl.signal })), { text }];
      let contents = [{ role: "user", parts }];
      // Careful requests for plans, class times and exam-style material; quick ones for the rest.
      const kind = (expect === "checklist" && !meta?.termsOnly) || expect === "sizes" || expect === "priorities" || expect === "schedule" || meta?.careful ? "careful"
        : expect === "weights" && !files.length ? "small" : "quick";
      const json = !!TAGS[expect];
      reply = (await generate(contents, { onText, signal: ctl.signal, kind, onStatus, json, system: json ? JSON_ONLY : null })).text;
      // Not in the right shape (rare): ask once more in the same conversation.
      if (!replyProgress(expect, wrap(expect, reply)).done) {
        setWatch({ phase: "thinking", got: 0, total: 0 });
        contents = [...contents, { role: "model", parts: [{ text: reply }] }, { role: "user", parts: [{ text: redoPrompt(expect) }] }];
        reply = (await generate(contents, { onText, signal: ctl.signal, kind, onStatus, json, system: json ? JSON_ONLY : null })).text;
      }
    }
    if (my !== seq) return true;
    setWatch({ phase: "reading", got: replyProgress(expect, wrap(expect, reply)).got, total: 0 });
    await importReply(wrap(expect, reply));
  } catch (e) {
    if (e.name === "AbortError" || my !== seq) return true;
    await trouble(e);
  } finally { clearInterval(tick); if (running?.seq === my) running = null; }
  return true;
}
const wrap = (expect, t) => (/```/.test(t) || !TAGS[expect] ? t : `\`\`\`${TAGS[expect]}\n${t}\n\`\`\``);

// Something went wrong: say what, in plain words. The request is kept, so "Try again" sends it again.
async function trouble(e) {
  const k = e instanceof GeminiError ? e.kind : "other";
  const why = { limit: `Today's usage is used up. It resets at ${await resetAt()}.`, offline: "You seem to be offline.", busy: "Google's servers are busy right now.", cut: "It stopped before it finished.",
    key: "Your Google connection needs to be set up again.", region: "Google doesn't offer this where you are.", disabled: "Your Google connection isn't finished yet.", blocked: "Google wouldn't answer this one." }[k] || e.message;
  state.watch = { phase: "failed", got: 0, total: 0, why, kind: k };
  views.banner?.();
  if (k === "key" || k === "disabled") {
    const { openAiSetup } = await import("./aisetup.js");
    toast(why, { error: true, ms: 12000, action: { label: "Reconnect", run: () => openAiSetup({ again: true }) } });
    return;
  }
  toast(why, { error: k === "other", ms: 9000 });
}
const resetAt = async () => (await import("./mastery.js")).resetTime();

/** Cancels whatever is running here (the banner's ×). */
export function stopDirect() { seq++; running?.ctl.abort(); running = null; }
/** "Try again" in the banner, and after the panel was closed while a request ran. */
export async function rerunPending({ importReply }) {
  const p = state.pending;
  if (!p?.direct || !p.request) return false;
  return runDirect(p.direct, { ...p.request, expect: p.expect, meta: p.meta, title: p.title }, { importReply });
}

// ---------- the progress line (aiflow.js draws it) ----------
function setWatch(w) {
  const before = state.watch?.phase;
  state.watch = w;
  if (before !== w.phase && (w.phase === "failed" || before === "failed")) return views.banner?.();
  views.paintWatch?.();
}
const NOUN = { quiz: "question", checklist: "item", schedule: "class time", sizes: "estimate", priorities: "task" };
const WHAT = { quiz: "Curating your questions", checklist: "Curating this lecture", schedule: "Finding your class times", sizes: "Sizing up your assignments", priorities: "Planning your week", weights: "Reading your grade weights" };
export function directWatchText() {
  const p = state.pending, w = state.watch || { phase: "thinking" };
  const what = WHAT[p?.expect] || "Working on it";
  const noun = NOUN[p?.expect];
  switch (w.phase) {
    case "writing": return { label: `${what}…`, pct: w.total ? Math.min(95, (100 * w.got) / w.total) : noun && w.got ? Math.min(90, 10 + w.got * 6) : null };
    case "reading": return { label: `${what}…`, pct: 100 };
    case "failed": return { label: w.why || "That didn't finish.", pct: 0, cut: true };
    default: return { label: `${what}…`, pct: 4 };
  }
}

// ---------- answers to read (study guide, questions about a lecture, search) ----------
// Requests that don't come back as data open here as a short chat: the answer, and a box for follow-up questions.
export async function openAnswer({ text, files = [], title = "" }) {
  const dlg = $("#sheet");
  const log = h("div", { class: "chat-log", role: "log", "aria-live": "polite" });
  const input = h("textarea", { rows: 2, placeholder: "Ask a follow-up…", "aria-label": "Ask a follow-up question" });
  const send = h("button", { class: "btn small", type: "submit" }, "Ask");
  const contents = [];
  let ctl = null;
  const bubble = (who) => { const b = h("div", { class: `chat-msg ${who}` }); log.append(b); return b; };
  const ask = async (parts, shown) => {
    if (shown) bubble("me").append(shown);
    const out = bubble("ai");
    out.append(h("span", { class: "muted" }, "Thinking…"));
    contents.push({ role: "user", parts });
    send.disabled = true; ctl = new AbortController();
    try {
      const r = await generate(contents, { signal: ctl.signal, onText: (t) => { out.replaceChildren(md(t)); } });
      contents.push({ role: "model", parts: [{ text: r.text }] });
      out.replaceChildren(md(r.text), h("button", { class: "linkish chat-copy", onclick: async () => { await copyText(r.text); toast("Copied"); } }, "Copy"));
    } catch (e) {
      if (e.name === "AbortError") return;
      contents.pop();
      out.replaceChildren(h("span", { class: "note warn" }, e.message));
    } finally { send.disabled = false; input.focus(); }
  };
  const form = h("form", { class: "chat-form", onsubmit: (e) => { e.preventDefault(); const q = input.value.trim(); if (!q || send.disabled) return; input.value = ""; ask([{ text: q }], q); } }, input, send);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
  dlg.classList.add("answer");
  dlg.replaceChildren(h("div", { class: "sheet-in" },
    h("div", { class: "sheet-head" }, h("div", { class: "grow" }, h("b", {}, title || "Ask")),
      h("button", { class: "ghost", "aria-label": "Close", onclick: () => dlg.close() }, icon("close", 18))),
    log, form));
  dlg.onclick = null;
  dlg.addEventListener("close", () => { ctl?.abort(); dlg.classList.remove("answer"); }, { once: true });
  if (!dlg.open) dlg.showModal();
  // Answers in the background, so the button that opened this is done right away.
  (async () => {
    const key = (await getKey())?.key;
    let parts;
    try { parts = [...(await fileParts(files, key)), { text }]; }
    catch (e) { log.append(h("div", { class: "note warn" }, e.message)); return; }
    await ask(parts, null);
  })();
}

// A little Markdown for answers: headings, lists, bold, paragraphs; code and math as in questions.
export function md(src) {
  const box = h("div", { class: "md" });
  const blocks = String(src || "").split(/(```[\s\S]*?(?:```|$))/);
  for (const b of blocks) {
    if (!b) continue;
    if (b.startsWith("```")) { box.append(rich(b)); continue; }
    let list = null;
    for (const raw of b.split("\n")) {
      const line = raw.trimEnd();
      const hm = line.match(/^(#{1,4})\s+(.*)$/), bm = line.match(/^\s*[-*•]\s+(.*)$/), nm = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
      if (hm) { list = null; box.append(h(`h${Math.min(4, hm[1].length + 2)}`, {}, inline(hm[2]))); continue; }
      if (bm || nm) {
        const tag = bm ? "ul" : "ol";
        if (!list || list.tagName.toLowerCase() !== tag) { list = h(tag, {}); box.append(list); }
        list.append(h("li", {}, inline(bm ? bm[1] : nm[2])));
        continue;
      }
      list = null;
      if (line.trim()) box.append(h("p", {}, inline(line)));
    }
  }
  return box;
}
function inline(s) {
  const frag = document.createDocumentFragment();
  s.split(/\*\*(.+?)\*\*/g).forEach((seg, i) => { if (seg) frag.append(i % 2 ? h("b", {}, rich(seg)) : rich(seg)); });
  return frag;
}
