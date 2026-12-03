// "Report a problem" and "Your courses also use…": the only things CampusPilot ever sends to its developer, and only
// when the student presses Send. Everything that would go is shown first ("See exactly what's sent").
import { h, $, state, toast, visibleSnapshot, ai, send } from "./core.js";
import { icon } from "../lib/icons.js";
import { recentErrors, scrub } from "../lib/errlog.js";
import { reportLog } from "../lib/devlog.js";

export const API = "https://campuspilot.clabianco.fyi/api";
const KINDS = [["bug", "Something isn't working"], ["idea", "An idea or request"], ["other", "Something else"]];

async function post(path, body) {
  const res = await fetch(`${API}/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `The report server said ${res.status}. Try again in a little while.`);
  return j;
}

export const WHERE = [["canvas", "On a Canvas page"], ["panel", "In the CampusPilot panel"], ["practice", "While practicing"], ["viewer", "In the slide viewer"], ["week", "On the Study schedule"], ["other", "Somewhere else"]];

// Settings without anything personal, and only the ones that matter where the problem happened.
const SAFE_TEXT = new Set(["aiProvider", "theme", "quizDifficulty", "textSize"]);
const FOR_WHERE = {
  canvas: /^(look|darkMode|dashTodo|replaceTodo|replaceFeedback|hideDone|lectureButtons|cardBadges|onlyFavorites|daysAhead|videoSpeed\w*|calOverlay\w*|highContrast|reduceMotion|readableFont)$/,
  panel: /^(aiProvider|aiAutofill|aiClipboard|autoSets|quizCount|quizDifficulty|showHelp|onlyFavorites|daysAhead|textSize|highContrast|reduceMotion|readableFont|conn|connFound|lectureShow|hiddenCourses)$/,
  practice: /^(aiProvider|autoSets|quizCount|quizDifficulty|masteryLevel|textSize|reduceMotion)$/,
  viewer: /^(textSize|highContrast|look)$/,
  week: /^(daysAhead|onlyFavorites|hiddenCourses|calOverlay\w*|gcal\w*)$/,
};
FOR_WHERE.other = new RegExp(`${FOR_WHERE.panel.source}|${FOR_WHERE.canvas.source}`);
const plain = (k, v) => {
  if (/token|key|secret|password|email|url|link|path|note|name$/i.test(k)) return v ? "(set)" : "(empty)";
  if (typeof v === "boolean" || typeof v === "number") return v;
  if (typeof v === "string") return SAFE_TEXT.has(k) || /^#?[\w-]{1,24}$/.test(v) ? v.slice(0, 40) : v ? "(set)" : "(empty)";
  if (Array.isArray(v)) return `(${v.length} items)`;
  if (v && typeof v === "object") return `(${Object.keys(v).length} entries)`;
  return null;
};
function safeSettings(s = {}, where = "panel") {
  const want = FOR_WHERE[where] || FOR_WHERE.panel;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (!want.test(k)) continue;
    // the Canvas look is choices only (theme, colors, card style, font): shown in full, since it's often the answer
    if (k === "look" && v && typeof v === "object") { out.look = Object.fromEntries(Object.entries(v).map(([a, b]) => [a, plain(a, b)])); continue; }
    out[k] = plain(k, v);
  }
  return out;
}
// What's on screen, as text: course names become "Course A", "Course B"…, and every number and email is hidden
// (so no grades, points or IDs). Version numbers ("6.5.1") stay.
function screenText() {
  const courses = visibleSnapshot()?.courses || [];
  const panel = document.querySelector("section[role=tabpanel]:not([hidden])");
  const sheet = $("#sheet")?.open && !$("#sheet").querySelector(".report-sheet") ? `\n[Open sheet]\n${$("#sheet").innerText}` : "";
  const runner = !$("#runner")?.hidden ? `\n[Practice window]\n${$("#runner").innerText}` : "";
  let t = `${panel?.innerText || ""}${sheet}${runner}`.replace(/\n{2,}/g, "\n");
  courses.forEach((c, i) => {
    for (const n of [c.name, c.code, c.course_code].filter((x) => x && x.length > 2)) t = t.split(n).join(`Course ${String.fromCharCode(65 + (i % 26))}`);
  });
  t = t.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]");
  return t.split(/(\b\d+\.\d+\.\d+\b)/).map((part, i) => (i % 2 ? part : part.replace(/\d/g, "#"))).join("").slice(0, 3000);
}

/** The technical details a report carries when "Include technical details" is on. */
export async function snapshot({ where = "panel", canvas = null, offTest = null } = {}) {
  const m = chrome.runtime.getManifest();
  const st = await chrome.storage.local.get(["checklists", "aiKey", "syncAccount"]);
  const ua = navigator.userAgentData;
  const s = state.settings || {};
  const errors = (await recentErrors()).filter((e) => Date.now() - e.at < 3 * 864e5).slice(-15)
    .map((e) => ({ where: e.where, msg: scrub(e.msg), stack: scrub(e.stack), ago: `${Math.max(1, Math.round((Date.now() - e.at) / 60e3))} min ago` }));
  const base = {
    where,
    version: m.version,
    browser: ua ? `${ua.brands?.filter((b) => !/not/i.test(b.brand)).map((b) => `${b.brand} ${b.version}`).join(", ")} · ${ua.platform}${ua.mobile ? " (mobile)" : ""}` : navigator.userAgent.slice(0, 160),
    language: navigator.language,
    darkSystem: matchMedia("(prefers-color-scheme: dark)").matches,
    canvasAddress: s.canvasUrl ? (/instructure\.com/i.test(s.canvasUrl) ? "instructure.com" : "school's own address") : "not connected",
    errors,
    recently: (state.trail || []).map((x) => `${Math.max(0, Math.round((Date.now() - x.at) / 60e3))} min ago: ${x.what}`),
    settings: safeSettings(s, where),
  };
  if (where === "canvas") return { ...base, canvasPage: canvas || { found: false }, withoutCampusPilot: offTest };
  let usage = null;
  if (st.aiKey) usage = await (await import("../lib/gemini.js")).usageToday().catch(() => null);
  return {
    ...base,
    panel: { tab: state.tab, width: innerWidth, courses: visibleSnapshot()?.courses?.length || 0, studySets: Object.keys(st.checklists || {}).length, sync: !!st.syncAccount },
    ai: { provider: ai().id, gemini: !!st.aiKey, usage, waitingFor: state.pending?.kind || state.pending?.expect || null, curating: await send("CURATE_SUMMARY").catch(() => null) },
    onScreen: screenText(),
  };
}

// A picture the student picks, made small (at most 1280 px wide, JPEG) so it sends quickly.
async function shrink(file) {
  const img = await createImageBitmap(file);
  const scale = Math.min(1, 1280 / img.width, 1600 / img.height);
  const cv = new OffscreenCanvas(Math.round(img.width * scale), Math.round(img.height * scale));
  cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
  const blob = await cv.convertToBlob({ type: "image/jpeg", quality: 0.72 });
  if (blob.size > 900e3) throw new Error("That picture is too big even after shrinking. Try a smaller screenshot.");
  return new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsDataURL(blob); });
}

/** The "Report a problem" sheet. where: preset place ("panel" when opened from an error message). */
export function openReport({ kind = "bug", text = "", where = "" } = {}) {
  const dlg = $("#sheet");
  let picture = null, tech = true, withLog = true, canvas = null, offTest = null;
  const what = h("textarea", { rows: 5, placeholder: "What happened, and what did you expect? The more specific, the faster it gets fixed.", "aria-label": "What happened" });
  what.value = text;
  const kindSel = h("select", { "aria-label": "What it's about", onchange: () => drawWhere() }, KINDS.map(([v, l]) => h("option", { value: v, selected: v === kind }, l)));
  const whereSel = h("select", { "aria-label": "Where it happened", onchange: () => { offTest = null; drawWhere(); } },
    h("option", { value: "", selected: !where }, "Pick one…"), WHERE.map(([v, l]) => h("option", { value: v, selected: v === where }, l)));
  const whereBox = h("div", { class: "rp-where" });
  const email = h("input", { type: "email", placeholder: "Your email (only if you'd like a reply)", "aria-label": "Your email, optional", autocomplete: "email" });
  const preview = h("pre", { class: "rp-preview" });
  const shotName = h("span", { class: "meta" }, "");
  const fileIn = h("input", { type: "file", accept: "image/*", hidden: true, onchange: async (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    try { picture = await shrink(f); shotName.textContent = `${f.name} (attached)`; } catch (err) { picture = null; shotName.textContent = ""; toast(err.message, { error: true }); }
  } });
  const techBox = h("input", { type: "checkbox", checked: true, onchange: (e) => { tech = e.target.checked; } });
  const sendBtn = h("button", { class: "btn block" }, "Send");
  const isBug = () => kindSel.value === "bug";

  // On a Canvas page: which kind of page, and a one-reload test without CampusPilot's changes.
  async function drawWhere() {
    whereBox.replaceChildren();
    if (!isBug() || whereSel.value !== "canvas") return;
    whereBox.append(h("div", { class: "meta" }, "Looking at your Canvas tab…"));
    canvas = await send("CANVAS_STATE").catch(() => null);
    if (whereSel.value !== "canvas") return;
    if (!canvas?.found) {
      whereBox.replaceChildren(h("div", { class: "note warn" }, "No Canvas tab is open. Open the Canvas page where it happened, then come back here."),
        h("button", { class: "btn small soft", onclick: drawWhere }, "Look again"));
      return;
    }
    const pageWords = canvas.page ? `the Canvas ${canvas.page} page` : "a Canvas page";
    const result = offTest === "fixed" ? "Without CampusPilot the page worked, so CampusPilot caused it. Thanks: that's the most useful thing to know."
      : offTest === "same" ? "Without CampusPilot it still happened, so it's probably Canvas itself. Still worth sending."
      : offTest === "unsure" ? "Noted: not sure whether it changed." : null;
    whereBox.replaceChildren(
      h("div", { class: "meta" }, `Found ${pageWords}${canvas.active ? " (the tab you're on)" : ""}. The report says which parts of Canvas and of CampusPilot were showing there, never what the page says.`),
      result ? h("div", { class: "note" }, result) : h("div", { class: "rp-off" },
        h("b", {}, "Quick test (optional, 20 seconds)"),
        h("p", { class: "muted" }, "Reload that page once without CampusPilot's changes and see whether the problem goes away. It tells us right away whether CampusPilot is the cause."),
        h("button", { class: "btn small", onclick: offTestRun }, "Try the page without CampusPilot")));
  }
  async function offTestRun() {
    try { await send("CANVAS_OFF_TEST", { tabId: canvas.tabId }); } catch (e) { toast(e.message, { error: true }); return; }
    whereBox.replaceChildren(h("div", { class: "rp-off" },
      h("b", {}, "Look at the Canvas tab now"),
      h("p", { class: "muted" }, "It reloaded without CampusPilot's changes (no theme, no extra lists or buttons). Is the problem still there?"),
      h("div", { class: "actions" },
        ...[["fixed", "It's fixed now"], ["same", "Still broken"], ["unsure", "Not sure"]].map(([v, l]) => h("button", { class: `btn small${v === "fixed" ? "" : " soft"}`, onclick: async () => {
          offTest = v;
          const without = await send("CANVAS_STATE").catch(() => null); // the page as it was without CampusPilot
          if (without?.found) canvas = { ...canvas, withoutCampusPilot: { canvasParts: without.canvasParts, paused: without.paused } };
          await send("CANVAS_OFF_END", { tabId: canvas.tabId }).catch(() => {});
          toast("CampusPilot is back on in that tab.");
          drawWhere();
        } }, l)))));
  }

  const body = () => ({ kind: kindSel.value, where: whereSel.value || null, text: what.value.trim().slice(0, 5000), email: email.value.trim().slice(0, 200) || null });
  // The report server keeps up to 80,000 characters of details: the activity log fills what the rest leaves free.
  const details = async () => {
    if (!tech) return null;
    const d = await snapshot({ where: whereSel.value || "other", canvas, offTest });
    if (!withLog) return d;
    const room = 76000 - JSON.stringify(d).length;
    if (room < 2000) return d;
    let log = await reportLog(room);
    while (log.length && JSON.stringify({ ...d, activityLog: log }).length > 78000) log = log.slice(Math.ceil(log.length / 10));
    return { ...d, activityLog: log };
  };
  sendBtn.onclick = async () => {
    const b = body();
    if (b.text.length < 8) { toast("Say a little about what happened first.", { error: true, log: false }); what.focus(); return; }
    if (isBug() && !b.where) { toast("Pick where it happened. It's the first thing we look at.", { error: true, log: false }); whereSel.focus(); return; }
    if (b.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) { toast("That email doesn't look right (or leave it empty).", { error: true, log: false }); return; }
    sendBtn.disabled = true; sendBtn.textContent = "Sending…";
    try {
      const r = await post("report", { ...b, details: await details(), picture, version: chrome.runtime.getManifest().version });
      dlg.close();
      toast(`Thanks! Your report was sent${r.id ? ` (reference ${r.id})` : ""}.${b.email ? " You'll get a reply by email." : ""}`, { ms: 8000 });
    } catch (e) { toast(e.message || "Couldn't send. Check your internet connection and try again.", { error: true }); sendBtn.disabled = false; sendBtn.textContent = "Send"; }
  };
  dlg.replaceChildren(h("div", { class: "sheet-in report-sheet" },
    h("div", { class: "sheet-head" }, h("div", { class: "grow" }, h("b", {}, "Report a problem or send an idea"), h("div", { class: "meta" }, "Goes to CampusPilot's developer.")),
      h("button", { class: "ghost", "aria-label": "Close", onclick: () => dlg.close() }, icon("close", 18))),
    h("label", { class: "field" }, "What it's about"), kindSel,
    h("label", { class: "field" }, "Where did it happen?"), whereSel, whereBox,
    h("label", { class: "field" }, "What happened"), what,
    h("div", { class: "row", style: "gap:8px;margin-top:8px" }, h("button", { class: "btn small soft", onclick: () => fileIn.click() }, "Attach a screenshot"), shotName, fileIn),
    h("label", { class: "rp-tech" }, techBox, h("span", {}, h("b", {}, "Include technical details"), h("small", { class: "muted" },
      "Recommended: it helps us find and fix the problem much faster. The CampusPilot version, your browser, the settings that matter where it happened, recent error messages and the last few screens you used. For a Canvas page: which parts of the page were showing. For the panel: the text of the screen, with course names replaced by letters and every number hidden. Never your Canvas files or grades, passwords, keys or what you've written."))),
    h("label", { class: "rp-tech" }, h("input", { type: "checkbox", checked: true, onchange: (e) => { withLog = e.target.checked; } }), h("span", {}, h("b", {}, "Include the activity log"),
      h("small", { class: "muted" }, "What CampusPilot did in the last while (with the technical details on): which lectures it read and curated, how Google answered, errors, and the buttons you tapped. It names lecture files but never their contents, your grades, passwords or keys. It's kept on this computer and only sent with a report."))),
    h("details", { class: "rp-see", ontoggle: async (e) => { if (e.target.open) preview.textContent = JSON.stringify({ ...body(), details: await details(), picture: picture ? "(your screenshot)" : null }, null, 2); } },
      h("summary", {}, "See exactly what's sent"), preview),
    email,
    h("div", { class: "su-foot" }, sendBtn, h("div", { class: "hint", style: "margin-top:6px" }, "Sent only when you press Send. See the privacy policy for how reports are kept."))));
  if (!dlg.open) dlg.showModal();
  if (where) drawWhere();
  setTimeout(() => (where ? what : whereSel).focus(), 50);
}

// ---------- "Your courses also use…" ----------
/** Tools the student's courses link to that CampusPilot doesn't connect to yet (and not already sent or dismissed). */
export async function wantedTools() {
  const { connScan = {}, toolAsk = {} } = await chrome.storage.local.get(["connScan", "toolAsk"]);
  const ids = new Set((visibleSnapshot()?.courses || []).map((c) => String(c.id)));
  const count = new Map();
  for (const [id, r] of Object.entries(connScan)) if (ids.has(String(id))) for (const t of r?.tools || []) if (!t.supported) count.set(t.name, (count.get(t.name) || 0) + 1);
  return [...count].filter(([name]) => !toolAsk[name]).map(([name, courses]) => ({ name, courses }));
}
export async function toolsCard() {
  const tools = await wantedTools();
  if (!tools.length) return null;
  const names = tools.map((t) => t.name);
  const list = names.length <= 3 ? names.join(", ").replace(/, ([^,]*)$/, " and $1") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
  const mark = async (v) => { const { toolAsk = {} } = await chrome.storage.local.get("toolAsk"); for (const n of names) toolAsk[n] = v; await chrome.storage.local.set({ toolAsk }); };
  const card = h("div", { class: "card note-card tools-card" },
    h("b", {}, "Your courses also use " + list),
    h("p", { class: "muted", style: "margin:4px 0 8px" }, "CampusPilot can't connect to these yet. Want it to? Tell us, and the most-asked-for ones get built first. Only the names are sent (" + names.join(", ") + "), nothing about you or your courses."),
    h("div", { class: "actions" },
      h("button", { class: "btn small", onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { await post("suggest", { tools: tools.map((t) => ({ name: t.name, courses: Math.min(t.courses, 9) })), version: chrome.runtime.getManifest().version }); await mark("sent"); card.remove(); toast("Thanks! Noted."); }
        catch (err) { e.currentTarget.disabled = false; toast(err.message, { error: true }); }
      } }, "Ask for these"),
      h("button", { class: "btn small soft", onclick: async () => { await mark("no"); card.remove(); } }, "No thanks")));
  return card;
}
export { send };
