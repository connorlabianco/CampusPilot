// "Turn on practice": the one-time setup. CampusPilot's Terms of Use once (everything that needs explaining is
// there), then one button. Google's own key page opens in a small window: pick a personal Google account, press
// "Create API key", and CampusPilot picks the key up by itself (from the page, or from the clipboard after Google's
// Copy button). If that page doesn't work, the other way makes the key through Google sign-in (lib/gkey.js), and
// Google's terms open in a small window that closes by itself once they're accepted.
import { h, state, toast, saveSettings, rerender } from "./core.js";
import { icon } from "../lib/icons.js";
import { checkKey, setKey, findKeyIn, looksLikeKey, ORIGINS as GEMINI_ORIGINS } from "../lib/gemini.js";
import { makeKeyWithGoogle, ORIGINS as SETUP_ORIGINS, STEPS, TERMS_URL, STUDIO_URL } from "../lib/gkey.js";
import { termsOfUse } from "./terms.js";

const STUDIO_ORIGINS = ["https://aistudio.google.com/*"];
// Google's account chooser first: a personal account can be picked even when Chrome is signed in to a school one.
const STUDIO_START = `https://accounts.google.com/AccountChooser?continue=${encodeURIComponent(STUDIO_URL)}`;

let open = null;
/** Opens the setup. Resolves true once practice is on, false if closed. */
export function openAiSetup({ again = false, start = "home" } = {}) {
  if (open) return open.promise;
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  const dlg = h("dialog", { class: "sheet ai-pick ai-setup", "aria-label": "Turn on practice" });
  const body = h("div", { class: "sheet-in" });
  dlg.append(body);
  const cleanups = new Set();
  const clean = () => { for (const f of cleanups) f(); cleanups.clear(); };
  const finish = (ok) => { clean(); dlg.close(); dlg.remove(); open = null; resolve(ok); rerender(); };
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(false); });
  open = { promise };
  const head = (title, sub = null, back = null) => h("div", { class: "sheet-head" },
    back ? h("button", { class: "ghost", "aria-label": "Back", onclick: back }, icon("back", 18)) : null,
    h("div", { class: "grow" }, h("b", {}, title), sub ? h("div", { class: "meta" }, sub) : null),
    h("button", { class: "x-btn", "aria-label": "Close", onclick: () => finish(false) }, icon("close", 16)));
  const show = (...kids) => { clean(); body.replaceChildren(...kids.flat().filter(Boolean)); body.scrollTop = 0; };

  // ---- 0. CampusPilot's Terms of Use, once ----
  const terms = () => show(termsOfUse({ onAccept: async () => { await saveSettings({ termsAccepted: Date.now() }); home(); }, onClose: () => finish(false) }));

  // ---- 1. one button ----
  const home = () => {
    if (!state.settings.termsAccepted) return terms();
    show(
      head(again ? "Reconnect Google" : "Turn on practice", "Free. Takes about 20 seconds."),
      h("div", { class: "setup-main" },
        h("button", { class: "btn block google-btn", onclick: studio }, h("span", { class: "g-mark", "aria-hidden": "true" }, "G"), "Continue with Google"),
        h("p", { class: "hint", style: "margin:8px 2px 0" }, "Use a personal Google account (like Gmail).")));
  };

  // ---- 2. Google's key page in a small window; the key is picked up by itself ----
  // anything unexpected lands on the "Not turned on yet" screen rather than a button that does nothing
  const studio = () => openStudio().catch((e) => trouble(e));
  const openStudio = async () => {
    // Chrome asks for the site in this click, so it comes first.
    const ok = await chrome.permissions.request({ origins: [...STUDIO_ORIGINS, ...GEMINI_ORIGINS] }).catch(() => false);
    if (!ok) return home();
    const win = await popup(STUDIO_START);
    const status = h("div", { class: "hint", role: "status" });
    show(head("Get your free key", null, home),
      h("ol", { class: "setup-steps" },
        h("li", {}, "In the Google window, pick your personal account."),
        h("li", {}, "Press ", h("b", {}, "Create API key"), ".")),
      h("div", { class: "curating", role: "status" }, h("b", {}, "Waiting for your key…"), h("div", { class: "cur-bar" }, h("i", { class: "indet" }))),
      status,
      h("div", { class: "setup-or" }, h("button", { class: "linkish", onclick: () => { closeWin(win); cloud(); } }, "Having trouble? Try another way")));
    let got = false;
    const take = async (k) => {
      if (got || !looksLikeKey(k)) return;
      got = true;
      status.textContent = "Checking the key…";
      try {
        const pick = await checkKey(k);
        await setKey({ key: k, source: "studio", ...pick, modelsAt: Date.now() });
        await saveSettings({ aiProvider: "gemini-key", onboarded: true });
        closeWin(win);
        done();
      } catch (e) { got = false; status.textContent = e.kind === "region" ? e.message : "That key didn't work yet. Press Create API key again, or try another way."; }
    };
    // the key on Google's page (read by a small script CampusPilot runs in that window only)
    const onMsg = (m) => { if (m?.type === "STUDIO_KEY" && m.key) take(m.key); };
    chrome.runtime.onMessage.addListener(onMsg);
    cleanups.add(() => chrome.runtime.onMessage.removeListener(onMsg));
    const inject = (tabId) => chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: watchForKey }).catch(() => {});
    const onUpd = (tabId, info, tab) => { if (tab.windowId === win?.id && info.status === "complete" && /^https:\/\/aistudio\.google\.com\//.test(tab.url || "")) inject(tabId); };
    chrome.tabs.onUpdated.addListener(onUpd);
    cleanups.add(() => chrome.tabs.onUpdated.removeListener(onUpd));
    // or Google's Copy button: the key is picked up from the clipboard when CampusPilot gets focus back
    const look = async () => { if (!document.hasFocus() || got) return; try { const k = findKeyIn(await navigator.clipboard.readText()); if (k) take(k); } catch { /* not allowed */ } };
    const onFocus = () => setTimeout(look, 200);
    window.addEventListener("focus", onFocus);
    const t = setInterval(look, 2500);
    cleanups.add(() => { window.removeEventListener("focus", onFocus); clearInterval(t); });
    // the window was closed without a key: the other way
    const onGone = (id) => { if (id === win?.id && !got) { chrome.windows.onRemoved.removeListener(onGone); setTimeout(() => { if (!got && open) closedWithout(); }, 600); } };
    chrome.windows.onRemoved.addListener(onGone);
    cleanups.add(() => chrome.windows.onRemoved.removeListener(onGone));
  };
  const closedWithout = () => show(head("No key yet", null, home),
    h("p", {}, "The Google window closed before a key was made."),
    h("button", { class: "btn block google-btn", onclick: studio }, h("span", { class: "g-mark", "aria-hidden": "true" }, "G"), "Open it again"),
    h("div", { class: "setup-or" }, h("button", { class: "linkish", onclick: cloud }, "Try another way")));

  // ---- 3. the other way: Google sign-in makes the key; Google's terms in a window that closes by itself ----
  const cloud = () => {
    // Chrome only asks for new site access during a click, so this comes first.
    const perm = chrome.permissions.request({ origins: SETUP_ORIGINS }).catch(() => false);
    const rows = STEPS.map((s) => h("li", {}, h("span", { class: "st-dot" }), h("span", {}, s)));
    const note = h("div", { class: "hint", role: "status" });
    show(head("Turning on practice", "Keep this open. About a minute."), h("ol", { class: "setup-progress" }, rows), note);
    const step = (i) => rows.forEach((li, k) => { li.className = k < i ? "done" : k === i ? "now" : ""; });
    let termsWin = null;
    (async () => {
      if (!(await perm)) throw Object.assign(new Error("CampusPilot needs to reach Google's setup pages."), { kind: "cancelled" });
      await makeKeyWithGoogle({ account: "", onStep: step,
        // Google needs its terms accepted once: they open in a small window; it closes itself once they're accepted
        onTerms: async () => { note.textContent = "Agree to Google's terms in the window that opened (once, free). It closes by itself."; termsWin = await popup(TERMS_URL); },
        termsOpen: async () => !!termsWin && !!(await chrome.windows.get(termsWin.id).catch(() => null)),
      });
      closeWin(termsWin);
      rows.forEach((li) => { li.className = "done"; });
      await saveSettings({ aiProvider: "gemini-key", onboarded: true });
      done();
    })().catch((err) => { closeWin(termsWin); trouble(err); });
  };
  const trouble = (err) => {
    const k = err.kind || "other";
    const msg = { cancelled: "Nothing was made.", school: "Your school blocks this on its Google accounts. Use a personal one, like Gmail.", terms: "Google's terms weren't accepted, so nothing was made.",
      projects: "Your Google account has too many Cloud projects. Delete one you don't use, or use Google's key page.", offline: "You seem to be offline.", region: err.message }[k] || "That didn't work this time.";
    show(head("Not turned on yet", null, home),
      h("p", {}, msg),
      h("button", { class: "btn block google-btn", onclick: studio }, h("span", { class: "g-mark", "aria-hidden": "true" }, "G"), k === "school" ? "Use a personal Google account" : "Try again"),
      err.detail && err.detail !== err.message ? h("details", { class: "setup-detail" }, h("summary", {}, "What Google said"), h("code", {}, err.detail)) : null);
  };

  // ---- ready ----
  const done = () => show(
    head("You're set", null),
    h("div", { class: "setup-done" }, h("span", { class: "okdot big", "aria-hidden": "true" }, icon("check", 22)),
      h("p", {}, "Curating your lectures now. The first ones are ready in a minute.")),
    h("button", { class: "btn block", onclick: () => finish(true) }, "Done"));

  // ---- a key the student already has (Settings › Advanced has keys from other services too) ----
  const paste = () => {
    const input = h("input", { type: "password", placeholder: "AIza…", "aria-label": "Your Google API key", autocomplete: "off", spellcheck: "false" });
    const status = h("div", { class: "hint", role: "status" });
    const go = async () => {
      const k = input.value.trim();
      if (!looksLikeKey(k)) { status.textContent = "A Google key starts with “AIza”."; return; }
      status.textContent = "Checking…";
      try { await chrome.permissions.request({ origins: GEMINI_ORIGINS }).catch(() => false); const pick = await checkKey(k); await setKey({ key: k, source: "pasted", ...pick, modelsAt: Date.now() }); await saveSettings({ aiProvider: "gemini-key", onboarded: true }); done(); }
      catch (e) { status.textContent = e.message; }
    };
    show(head("Paste a key", null, home), h("div", { class: "row", style: "gap:6px" }, input, h("button", { class: "btn small", onclick: go }, "Use it")), status);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    setTimeout(() => input.focus(), 30);
  };

  document.body.append(dlg);
  dlg.showModal();
  ({ home, paste, terms }[start] || home)();
  return promise;
}

// A small window next to the panel (not a new tab), so the student never loses their place.
async function popup(url) {
  const cur = await chrome.windows.getCurrent().catch(() => null);
  const w = 520, hgt = 680;
  const left = cur ? Math.max(0, (cur.left || 0) + Math.round(((cur.width || 1200) - w) / 2)) : undefined;
  const top = cur ? Math.max(0, (cur.top || 0) + 60) : undefined;
  return chrome.windows.create({ url, type: "popup", width: w, height: hgt, ...(left != null ? { left, top } : {}) }).catch(() => chrome.tabs.create({ url }).then(() => null));
}
const closeWin = (w) => { if (w?.id) chrome.windows.remove(w.id).catch(() => {}); };

// Runs in Google's key page (that window only): watches for a newly shown key and hands it to CampusPilot. Reads
// nothing else on the page.
function watchForKey() {
  if (window.__cpKeyWatch) return;
  window.__cpKeyWatch = true;
  const RE = /AIza[0-9A-Za-z_-]{35}/;
  let sent = "";
  const scan = () => {
    const fields = [...document.querySelectorAll("input, textarea")].map((el) => el.value || "");
    const texts = [...document.querySelectorAll("[role=dialog], mat-dialog-container, .cdk-overlay-container, code, pre")].map((el) => el.textContent || "");
    for (const t of [...fields, ...texts]) {
      const m = String(t).match(RE);
      if (m && m[0] !== sent) { sent = m[0]; chrome.runtime.sendMessage({ type: "STUDIO_KEY", key: m[0] }).catch?.(() => {}); return; }
    }
  };
  new MutationObserver(() => scan()).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["value"] });
  setInterval(scan, 1500);
  scan();
}
