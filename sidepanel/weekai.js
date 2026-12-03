// Study schedule (week/week.html): class times found from each course's syllabus (in the background), and opening it.
import { send, state, toast, plural, visibleSnapshot } from "./core.js";
import { parseSchedule, mergeClasses, emptyWeek, sectionSteps, applyCanvasGroups } from "../lib/schedule.js";

export const getWeek = async () => ({ ...emptyWeek(), ...((await chrome.storage.local.get("week")).week || {}) });
export const saveWeek = async (week) => { await chrome.storage.local.set({ week: { ...week, at: Date.now() } }); };

/** courseIds: which courses (default: every visible course). Found in the background, one course at a time. */
export async function findClassTimes(courseIds = null) {
  const courses = (visibleSnapshot()?.courses || state.snapshot?.courses || []).filter((c) => !courseIds || courseIds.includes(c.id));
  if (!courses.length) throw new Error("CampusPilot doesn't see any courses yet. Connect Canvas first.");
  toast("Finding your class times. They appear on your Study schedule in a minute.", { ms: 6000 });
  const r = await send("CLASS_TIMES_FIND", { courseIds: courses.map((c) => c.id) });
  toast(`Class times added for ${plural(r.got, "course")}.${r.missing.length ? ` None found for ${r.missing.join(", ")}.` : ""}${r.steps ? ` Pick your section${r.steps > 1 ? "s" : ""} on your Study schedule.` : ""}`, { ms: 9000 });
}

/** Opens the Study schedule, or brings it to the front if it's already open. */
export async function openWeek() {
  const tabId = await new Promise((resolve) => {
    const ch = new BroadcastChannel("studypilot-week");
    const t = setTimeout(() => { ch.close(); resolve(null); }, 300);
    ch.onmessage = (e) => { if (e.data?.type === "here") { clearTimeout(t); ch.close(); resolve(e.data.tabId); } };
    ch.postMessage({ type: "where" });
  });
  if (tabId != null) { const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null); if (tab) { chrome.windows?.update(tab.windowId, { focused: true }).catch(() => {}); return; } }
  // Open it in the window the panel belongs to (the panel can outlive the window that was focused).
  const win = await chrome.windows?.getCurrent?.().catch(() => null);
  try { await chrome.tabs.create({ url: chrome.runtime.getURL("week/week.html"), active: true, ...(win?.id != null ? { windowId: win.id } : {}) }); }
  catch (e) { try { await chrome.tabs.create({ url: chrome.runtime.getURL("week/week.html") }); } catch { toast(`Couldn't open your Study schedule: ${e.message}`, { error: true }); } }
}

/** Sections named by Canvas groups, put on the Study schedule right away (runs when it opens, once a day). */
export async function syncCanvasSections(courseIds, { force = false } = {}) {
  let week = await getWeek();
  if (!force && Date.now() - (week.placementsAt || 0) < 864e5) return false;
  const places = await send("PLACEMENTS", { courseIds }).catch(() => null);
  if (!places) return false;
  for (const [id, p] of Object.entries(places)) week = applyCanvasGroups(week, Number(id) || id, p);
  week.placementsAt = Date.now();
  await saveWeek(week);
  return true;
}
