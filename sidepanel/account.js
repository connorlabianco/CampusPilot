// One "Sign in with Google" for everything: sync between computers (a private app folder in the student's own
// Drive) and CampusPilot's free AI (a Gemini key in their own Google account, lib/gkey.js).
// The key goes into the same private folder, so the next sign-in, on this computer or another, finds it by itself.
import { send, saveSettings, state } from "./core.js";
import { getKey } from "../lib/gemini.js";
import { ORIGINS as SETUP_ORIGINS } from "../lib/gkey.js";

/** Is sync sign-in set up in this copy of CampusPilot? */
export const syncReady = () => state.sync?.ready !== false;

/**
 * Call straight from a click. hasKey: whether a key is already here (known before the click, so Chrome's site prompt,
 * which needs the click, is only shown when a key may have to be made).
 * sitesAsked: the caller already asked Chrome for those sites in the same click.
 * Resolves { account, ai: "ready" | "made" | "failed" | "skipped", error }.
 */
export function signInAll({ hasKey = false, sitesAsked = false, onStep = () => {} } = {}) {
  const perm = Promise.resolve(true);
  return (async () => {
    let account = null;
    if (syncReady()) {
      onStep(0, "Signing in with Google");
      const r = await send("SYNC_SIGN_IN"); // syncs right away: a key made on another computer comes back here
      account = r.account;
      state.sync = await send("SYNC_STATUS").catch(() => state.sync);
      state.bank = null;
    }
    // a key made on another computer comes back with the sync
    if ((await getKey())?.key) { await useGemini(); return { account, ai: "ready" }; }
    // practice is turned on separately ("Turn on practice"), so signing in only syncs
    await perm;
    return { account, ai: "skipped" };
  })();
}

async function useGemini() {
  if (state.settings.aiProvider !== "gemini-key") await saveSettings({ aiProvider: "gemini-key", onboarded: true });
}
