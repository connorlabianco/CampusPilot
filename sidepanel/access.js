// What this computer still needs Chrome to allow, worked out from the student's settings (which sync), and asked
// for in ONE Chrome prompt. Chrome never syncs site permissions, so after signing in on a new computer everything
// that was allowed on the old one (Canvas's file storage, Gradescope, the video site, JupyterHub, the practice service,
// alerts) has to be allowed again: this asks for all of it at once instead of one surprise prompt at a time.
import { h, state, toast } from "./core.js";
import { connOn } from "../lib/conn.js";
import { knownHubs } from "../lib/jupyter.js";
import { getKey, ownOther, ORIGINS as GEMINI_ORIGINS } from "../lib/gemini.js";
import { originsFor } from "../lib/otherai.js";

const FILE_HOSTS = ["https://*.amazonaws.com/*", "https://*.instructure-uploads.com/*", "https://*.inscloudgate.net/*"];
const GRADESCOPE = ["https://www.gradescope.com/*"];
const ALL_SITES = ["https://*/*", "http://*/*"];

/** [{ what (plain words), origins, permissions }] that aren't allowed on this computer yet. */
export async function neededAccess(settings = state.settings) {
  const s = settings || {};
  const wants = [];
  const key = await getKey().catch(() => null);
  if (key?.key) wants.push({ what: "practice", origins: ownOther(key) ? originsFor(key) : GEMINI_ORIGINS });
  if (s.canvasUrl) {
    const origin = (() => { try { return new URL(s.canvasUrl).origin; } catch { return ""; } })();
    if (origin && !/\.instructure\.com$/.test(new URL(origin).hostname)) wants.push({ what: "your Canvas", origins: [`${origin}/*`] });
    // signed in: lecture files come from the copies in the Google Drive app folder, so Canvas's file storage is only
    // asked for when a file isn't there yet (askFileHostAccess, at that moment)
    const { syncAccount } = await chrome.storage.local.get("syncAccount").catch(() => ({}));
    if (!syncAccount) wants.push({ what: "the servers where Canvas keeps your course files", origins: FILE_HOSTS });
  }
  const { gsSubmitted = {} } = await chrome.storage.local.get("gsSubmitted").catch(() => ({}));
  if (connOn(s, "gradescope") || Object.keys(gsSubmitted).length) wants.push({ what: "Gradescope", origins: GRADESCOPE });
  if (s.videoHost) wants.push({ what: "your lecture videos", origins: [`https://${s.videoHost}/*`] });
  const hubs = knownHubs(s).map((u) => { try { return `${new URL(u).origin}/*`; } catch { return null; } }).filter(Boolean);
  if (hubs.length) wants.push({ what: "JupyterHub", origins: hubs });
  if (s.videoSpeedOn) wants.push({ what: "video speed control", origins: ALL_SITES });
  if (s.alertsNotify === true || s.focusNotify === true) wants.push({ what: "alerts", permissions: ["notifications"] });
  const missing = [];
  for (const w of wants) {
    const has = await chrome.permissions.contains({ origins: w.origins || [], permissions: w.permissions || [] }).catch(() => true);
    if (!has) missing.push(w);
  }
  return missing;
}

/** One Chrome prompt for everything (call straight from a click). Resolves true when all of it was allowed. */
export async function askAllAccess(missing) {
  if (!missing?.length) return true;
  const origins = [...new Set(missing.flatMap((w) => w.origins || []))];
  const permissions = [...new Set(missing.flatMap((w) => w.permissions || []))];
  return chrome.permissions.request({ origins, permissions }).catch(() => false);
}

const listOf = (missing) => {
  const names = missing.map((w) => w.what);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
};

/** Home's card (and the end of signing in): one button that allows everything this computer still needs. */
export async function accessCard({ onDone } = {}) {
  const missing = await neededAccess();
  if (!missing.length) return null;
  const card = h("div", { class: "card access-card" },
    h("b", {}, "Finish setting up this computer"),
    h("p", { class: "muted", style: "margin:4px 0 10px" }, `Chrome needs your OK on this computer for ${listOf(missing)}. One prompt covers all of them.`),
    h("button", { class: "btn small", onclick: async () => {
      const ok = await askAllAccess(missing);
      const left = await neededAccess();
      if (!left.length) { toast("All set on this computer."); card.remove(); onDone?.(); }
      else if (!ok) toast(`Chrome didn't allow ${listOf(left)}. Press Allow to try again.`, { error: true, ms: 6000 });
      else { card.querySelector("p").textContent = `Still needed: ${listOf(left)}.`; }
    } }, "Allow"));
  return card;
}
