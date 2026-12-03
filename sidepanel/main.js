// CampusPilot side panel: Home · Courses · Study · Settings.
import { log as devlog } from "../lib/devlog.js";
window.addEventListener("unhandledrejection", (e) => devlog("error", "unhandled", { error: String(e.reason?.message || e.reason), stack: String(e.reason?.stack || "").split("\n").slice(0, 4).join(" | ") }));
// Every tap on a button, link or lecture (its label only, never anything typed), so a log shows what led up to a problem
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("button, a, summary, [role=button], [role=tab], .lec-main, input[type=checkbox], select");
  if (!b) return;
  const label = (b.getAttribute("aria-label") || b.textContent || b.title || b.name || b.tagName).replace(/\s+/g, " ").trim().slice(0, 60);
  devlog("panel", `tap: ${label}`, { tab: document.querySelector("[role=tab][aria-selected=true]")?.id?.replace("tab-", "") || null, ...(b.type === "checkbox" ? { checked: b.checked } : {}) });
}, true);
window.addEventListener("error", (e) => devlog("error", "uncaught", { error: e.message, at: `${e.filename}:${e.lineno}:${e.colno}`, stack: String(e.error?.stack || "").split("\n").slice(0, 6).join(" | ") }));
devlog("panel", "opened");
// coming back to a panel that was open while CampusPilot updated: reload it so everything works again
import("./core.js").then(({ reloadIfStale }) => { const check = () => { if (document.visibilityState === "visible") reloadIfStale(); }; document.addEventListener("visibilitychange", check); window.addEventListener("focus", check); });
import { h, $, state, send, TABS, go, rerender, applyA11y, lecturesFor, openCourse, toast, saveSettings } from "./core.js";
import { restorePending } from "./aiflow.js";
import { logError } from "../lib/errlog.js";
window.addEventListener("error", (e) => logError("panel", e.error || e.message));
window.addEventListener("unhandledrejection", (e) => logError("panel", e.reason));
import { openSheet, lectureScope, moduleScope } from "./sheet.js";
import "./views/today.js";
import "./views/courses.js";
import "./views/practice.js";
import "./views/settings.js";
import { icon } from "../lib/icons.js";
import { initFocus, focusClick } from "./focus.js";
import { openSearch } from "./search.js";
import { enableCollapse } from "../lib/collapse.js";

// Tell the background this panel is open, and keep the connection alive.
let port = null;
const connectPort = () => {
  try { port = chrome.runtime.connect({ name: "panel" }); port.onDisconnect.addListener(() => { port = null; setTimeout(connectPort, 1000); }); } catch { /* reloaded */ }
};
connectPort();
setInterval(() => { try { port?.postMessage({ beat: Date.now() }); } catch { /* reconnects */ } }, 20e3);

enableCollapse(document.body, { scope: "panel", onOpen: (card) => import("./core.js").then((m) => m.revealSoon(() => card)) });

TABS.forEach((t, i) => {
  const tab = $(`#tab-${t}`);
  tab.onclick = () => go(t, t === "courses" && state.tab === "courses" ? { course: null } : {});
  tab.onkeydown = (e) => {
    if (e.key === "ArrowRight") { go(TABS[(i + 1) % TABS.length]); $(`#tab-${state.tab}`).focus(); }
    if (e.key === "ArrowLeft") { go(TABS[(i + TABS.length - 1) % TABS.length]); $(`#tab-${state.tab}`).focus(); }
  };
});
initFocus();
$("#focusBtn").onclick = () => focusClick();
$("#searchBtn").onclick = () => openSearch();
// "?": shows or hides the explanations under things (on for new students; experienced ones turn it off).
$("#helpBtn").onclick = async () => { await saveSettings({ showHelp: state.settings.showHelp === false }); };
$("#sheet").addEventListener("click", (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
// After practice, sync soon (signed-in only); after a sync, show fresh data.
let syncSoon = null;
const syncAfter = (ms) => { clearTimeout(syncSoon); syncSoon = setTimeout(async () => {
  if (!state.sync?.account) return;
  try { await send("SYNC_NOW"); state.sync = await send("SYNC_STATUS"); state.bank = null; if ($("#runner").hidden) rerender(); } catch { /* offline: next time */ }
}, ms); };
state.onRunnerClose = () => { rerender(); syncAfter(3000); };

function showProgress(p) {
  const box = $("#progress");
  if (!p) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const pct = p.total ? Math.round((p.done / p.total) * 100) : null;
  box.classList.toggle("indeterminate", pct == null);
  box.querySelector(".fill").style.width = pct == null ? "" : `${Math.max(6, pct)}%`;
  box.querySelector(".label").textContent = p.label + (p.total ? ` · ${p.done}/${p.total}` : "");
}
// Curating in the background: one bar for the whole batch (every lecture being prepared), above everything, with
// a reminder to keep Chrome open: closing it stops curating until Chrome is opened again.
let curMoving = null;
async function showCurating() {
  const box = $("#curbar");
  const { curateBatch: b = {}, curateStatus: st = {}, curateWait: w = {}, settings: s = {} } = await chrome.storage.local.get(["curateBatch", "curateStatus", "curateWait", "settings"]);
  const keys = Object.keys(b.keys || {}), active = b.active || [];
  if (!keys.length || !active.length || s.curatePaused === true) { box.classList.add("hidden"); curMoving?.stop(); curMoving = null; try { localStorage.removeItem("cpBar:batch"); } catch { /* private */ } return; }
  box.classList.remove("hidden");
  const total = keys.length, done = total - active.length;
  const p = (done + active.reduce((a, k) => a + Math.min(0.95, st[k]?.stage === "ready" ? 1 : st[k]?.p || 0), 0)) / total;
  if (!curMoving) { const { smoothBar } = await import("./core.js"); curMoving = smoothBar(box.querySelector(".fill"), { start: 0.02, lead: 0.04, remember: "batch" }); curMoving.jump(p); }
  curMoving.set(p);
  const { googleDay, resetsAt } = await import("../lib/gemini.js");
  const usedUp = w.careful === googleDay() || w.quick === googleDay();
  box.querySelector(".cb-title").textContent = `Curating practice${b.now ? `: ${b.now}` : ""}`;
  box.querySelector(".cb-pct").textContent = total > 1 ? `${done} of ${total} ready` : `${Math.round(p * 100)}%`;
  box.querySelector(".label").textContent = s.devTestMode ? "Test mode: made-up practice, no Google usage."
    : usedUp && b.paused ? `Today's usage is used up. It carries on at ${resetsAt()}.`
    : "Keep Chrome open until this finishes. If you close it, it picks up where it left off next time.";
}
chrome.storage.local.onChanged.addListener((ch) => { if (ch.curateBatch || ch.curateStatus || ch.curateWait || ch.settings) showCurating().catch(() => {}); });
showCurating().catch(() => {});
chrome.storage.session.onChanged.addListener((ch) => {
  if (ch.progress) showProgress(ch.progress.newValue);
  if (ch.queuedLecture?.newValue) handleQueued(ch.queuedLecture.newValue);
});
// Gradescope allowed from anywhere (Home, Settings, a course's Files): refresh and check right away.
chrome.permissions.onAdded?.addListener((p) => {
  if ((p.origins || []).some((o) => /gradescope\.com/.test(o))) import("./core.js").then((m) => m.refreshAfterConnect("gradescope"));
});
chrome.storage.local.onChanged.addListener((ch) => {
  if (ch.snapshot) { state.snapshot = ch.snapshot.newValue; if (state.tab === "today" && $("#runner").hidden) rerender(); }
});
// New practice curated in the background: drop cached questions and refresh what's on screen (not mid-round,
// not with a sheet open, and at most every few seconds).
let curatedTimer = null;
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "CURATED") return;
  state.bank = null;
  clearTimeout(curatedTimer);
  curatedTimer = setTimeout(() => { if ($("#runner").hidden && !$("#sheet").open && (state.tab === "practice" || state.tab === "courses" || state.tab === "today")) rerender(); }, 2500);
});

// A course's lecture list changed on Canvas (found by a background check): show the new list where it's on screen.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "LECTURES_CHANGED") return;
  delete state.lectureCache[msg.courseId];
  if ($("#runner").hidden && !$("#sheet").open && state.tab === "courses") rerender();
});

// "Practice" buttons on Canvas lecture pages and module headers open the action sheet here.
let lastQueued = 0;
async function handleQueued(q) {
  if (q.at === lastQueued) return;
  lastQueued = q.at;
  await chrome.storage.session.remove("queuedLecture");
  if (Date.now() - q.at > 60e3) return;
  // From the My week page: find class times with the student's AI.
  if (q.action === "classTimes") {
    try { await (await import("./weekai.js")).findClassTimes(q.courseIds || null); } catch (e) { toast(e.message, { error: true, ms: 8000 }); }
    return;
  }
  openCourse(q.courseId, "lectures");
  try {
    const all = await lecturesFor(q.courseId).catch(() => []);
    if (q.lecture) {
      const key = `${q.courseId}:${q.lecture.type}:${q.lecture.page_url || q.lecture.file_id}`;
      const found = all.find((l) => l.key === key || (q.lecture.type === "File" ? l.file_id === q.lecture.file_id : l.page_url === q.lecture.page_url));
      await openSheet(lectureScope(q.courseId, found || { ...q.lecture, key }));
    } else if (q.module) {
      const items = all.filter((l) => l.module.trim() === q.module.trim());
      if (!items.length) throw new Error("This module has no lecture pages or slides CampusPilot can read.");
      await openSheet(moduleScope(q.courseId, q.module, items));
    }
  } catch (e) { toast(e.message, { error: true, ms: 8000 }); }
}

document.querySelectorAll("[data-icon]").forEach((el) => el.replaceChildren(icon(el.dataset.icon, el.classList.contains("logo") ? 18 : 20)));

(async () => {
  state.settings = await send("GET_SETTINGS");
  applyA11y();
  ({ snapshot: state.snapshot = null } = await chrome.storage.local.get("snapshot"));
  state.gcal = await send("GCAL_STATUS").catch(() => ({ connected: false }));
  await restorePending();
  state.sync = await send("SYNC_STATUS").catch(() => ({}));
  go("today");
  syncAfter(500);
  // CampusPilot's Terms of Use, once (a key from before 7.0, or from another computer): curating starts after Accept.
  if (state.settings.aiProvider === "gemini-key" && !state.settings.termsAccepted) setTimeout(async () => {
    const { termsOfUse } = await import("./terms.js");
    const dlg = $("#sheet");
    dlg.replaceChildren(h("div", { class: "sheet-in" }, termsOfUse({ onAccept: async () => { await saveSettings({ termsAccepted: Date.now() }); dlg.close(); send("CURATE_REFRESH", { force: true }).catch(() => {}); } })));
    if (!dlg.open) dlg.showModal();
  }, 900);
  // Curating keeps going in the background; opening the panel is a good moment to catch up on new lectures.
  if (state.snapshot) send("CURATE_REFRESH", { force: false }).catch(() => {});
  // A plan that's a week old, or missing new assignments, gets a fresh look from the AI (put in the AI list).
  if (state.snapshot) setTimeout(() => import("./plan.js").then((m) => m.checkPlan()).catch(() => {}), 6000);
  if (state.snapshot) send("EXAMS_STALE").then((r) => { if (r?.checked && state.tab === "today" && $("#runner").hidden) rerender(); }).catch(() => {});
  const { queuedLecture, progress } = await chrome.storage.session.get(["queuedLecture", "progress"]);
  if (progress) showProgress(progress);
  if (queuedLecture) handleQueued(queuedLecture);
})();

// CampusPilot was reloaded (an update, or reloaded on chrome://extensions) while this panel stayed open: the old panel
// can't open tabs or show its own pages any more (buttons do nothing, the What-If calculator shows a broken page).
// Load the new version in place as soon as that happens.
{
  const orphaned = () => { try { return !chrome.runtime?.id; } catch { return true; } };
  const recover = () => { if (orphaned()) location.reload(); };
  setInterval(recover, 2000);
  document.addEventListener("visibilitychange", recover);
  window.addEventListener("focus", recover);
  document.addEventListener("pointerdown", recover, true);
}

