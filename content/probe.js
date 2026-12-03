// Runs first on every Canvas page CampusPilot changes. Three small jobs, for "Report a problem":
//  1. Records errors from CampusPilot's own scripts on this page (never the page's own errors) in the error log.
//  2. Answers "what's on this Canvas tab?" for a report: the kind of page (IDs removed), which CampusPilot changes
//     are showing, and whether each part of Canvas that CampusPilot works with was found. No page text, no names,
//     no grades: only yes/no answers and the page's shape.
//  3. "Try this page without CampusPilot": for one reload, CampusPilot's other scripts here stay off
//     (window.__cpPaused), so the student can tell whether CampusPilot caused the problem.
(() => {
  if (window.__cpProbe) return;
  window.__cpProbe = true;
  const ME = chrome.runtime.getURL("");

  // ---- 3. paused for one reload? ----
  window.__cpPaused = chrome.storage.local.get("cpPause").then(({ cpPause }) => !!cpPause && cpPause.until > Date.now() && !cpPause.used
    && (!cpPause.host || cpPause.host === location.host)).catch(() => false);
  window.__cpPaused.then((p) => { if (p) chrome.storage.local.get("cpPause").then(({ cpPause }) => chrome.storage.local.set({ cpPause: { ...cpPause, used: Date.now() } })).catch(() => {}); });

  // ---- what kind of page this is (IDs and names removed) ----
  const pathShape = () => location.pathname.replace(/\/\d+(?=\/|$)/g, "/:id").replace(/\/(pages|files|modules\/items)\/[^/]+/g, "/$1/:name").slice(0, 120) || "/";
  const pageKind = () => {
    const p = location.pathname;
    if (p === "/" || /^\/dashboard/.test(p)) return "dashboard";
    if (/^\/calendar/.test(p)) return "calendar";
    if (/^\/courses\/\d+\/?$/.test(p)) return "course home";
    const m = p.match(/^\/courses\/\d+\/(\w+)/);
    if (m) return `course ${m[1]}`;
    return p.split("/")[1] || "other";
  };

  // ---- 1. errors from CampusPilot's scripts on this page ----
  let sent = 0;
  const log = (err, extra = "") => {
    if (sent >= 10) return;
    const stack = String(err?.stack || "");
    sent++;
    try { chrome.runtime.sendMessage({ type: "LOG_ERROR", payload: { where: `canvas ${pageKind()}`, msg: `${err?.message || err}${extra}`, stack: stack.split("\n").slice(0, 4).join(" | ") } }).catch?.(() => {}); } catch { /* extension reloaded */ }
  };
  window.__cpLog = log;
  const ours = (s) => String(s || "").includes(ME);
  window.addEventListener("error", (e) => { if (ours(e.filename) || ours(e.error?.stack)) log(e.error || e.message); });
  window.addEventListener("unhandledrejection", (e) => { if (ours(e.reason?.stack)) log(e.reason); });

  // ---- other extensions that theme Canvas (so CampusPilot's Canvas theme can stand aside) ----
  // Read from the page itself (no permission to list extensions): each leaves its own marks.
  //   Dark Reader: data-darkreader-mode / -scheme on <html>, <meta name="darkreader">, #dark-reader-style.
  //   BetterCanvas (also listed as BetterCampus): its dark mode is <style id="darkcss" class="bettercanvas-darkmode-enabled">
  //   with its colors as --bcbackground-0… on :root (only while it's really on: it can follow the computer's dark mode);
  //   gradient cards are #gradientcss; its to-do list .bettercanvas-todosidebar / #bettercanvas-todo-list; a hidden
  //   Recent Feedback is a rule in #bettercanvas-aesthetics.
  const BC = "BetterCanvas";
  function bcDarkOn() {
    const st = document.getElementById("darkcss");
    if (!st || !st.classList.contains("bettercanvas-darkmode-enabled") || !st.textContent.trim()) return false;
    return !!getComputedStyle(document.documentElement).getPropertyValue("--bcbackground-0").trim();
  }
  function scanOthers() {
    const d = document, html = d.documentElement;
    const themes = [];
    if (html.hasAttribute("data-darkreader-mode") || html.hasAttribute("data-darkreader-scheme") || d.querySelector("meta[name='darkreader'], #dark-reader-style")) themes.push("Dark Reader");
    const bcDark = bcDarkOn();
    if (bcDark || d.getElementById("gradientcss")?.textContent.trim()) themes.push(BC);
    const todo = !!d.querySelector(".bettercanvas-todosidebar, #bettercanvas-todo-list");
    const hidesFeedback = /\.recent_feedback\s*\{\s*display:\s*none/.test(d.getElementById("bettercanvas-aesthetics")?.textContent || "");
    return { themes, todo, bcDark, hidesFeedback };
  }
  // How light the page is, from a CSS color ("#161616", "rgb(…)"): 0 black … 1 white. Worked out off the page
  // (nothing is added to it, so other scripts watching the page don't see a change).
  const lightCache = new Map();
  function lightness(c) {
    if (lightCache.has(c)) return lightCache.get(c);
    let v = 1;
    try {
      const x = new OffscreenCanvas(1, 1).getContext("2d");
      x.fillStyle = "#fff"; x.fillStyle = c; x.fillRect(0, 0, 1, 1);
      const [r, g, b] = x.getImageData(0, 0, 1, 1).data;
      v = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    } catch { /* unknown color: light */ }
    lightCache.set(c, v);
    return v;
  }
  // data-sp-scheme: whether the page is dark, whoever made it dark, so CampusPilot's own parts (the due-soon list,
  // the plan on the calendar) match. data-sp-bc: BetterCanvas's dark mode is on (its colors and !important rules).
  const DARK_OURS = new Set(["dark", "midnight", "dim", "liquid-dark"]);
  function markScheme() {
    const html = document.documentElement, o = window.__cpOthers || {};
    if (o.bcDark) html.dataset.spBc = ""; else delete html.dataset.spBc;
    const ours = html.dataset.spTheme;
    const scheme = ours ? (DARK_OURS.has(ours) ? "dark" : "light")
      : o.bcDark ? (lightness(getComputedStyle(html).getPropertyValue("--bcbackground-0").trim() || "#fff") < 0.45 ? "dark" : "light") : null;
    if (scheme) { if (html.dataset.spScheme !== scheme) html.dataset.spScheme = scheme; } else delete html.dataset.spScheme;
  }
  window.__cpOthers = { themes: [], todo: false, bcDark: false, hidesFeedback: false };
  const recheck = () => {
    const now = scanOthers(), was = window.__cpOthers;
    const same = now.themes.join() === was.themes.join() && now.todo === was.todo && now.bcDark === was.bcDark && now.hidesFeedback === was.hidesFeedback;
    window.__cpOthers = now;
    markScheme();
    if (!same) window.dispatchEvent(new CustomEvent("cp-others", { detail: now }));
  };
  // Other extensions add their marks at different moments (and BetterCanvas switches its dark mode on and off live,
  // on a schedule, or with the computer's dark mode): watch the whole page for the first 20 seconds, then only
  // the few places those marks live.
  let pending = 0;
  const soon = () => { if (!pending) pending = setTimeout(() => { pending = 0; recheck(); }, 120); };
  // CampusPilot's own parts appearing (the calendar plan, the due-soon list) are no reason to look again.
  const mineNode = (n) => { const e = n.nodeType === 1 ? n : n.parentElement; return !!e && !!e.closest("[class^='sp-'], [class*=' sp-'], [id^='sp-']"); };
  const onPage = (muts) => { if (muts.some((m) => m.type === "attributes" || !(mineNode(m.target) || ([...m.addedNodes, ...m.removedNodes].length && [...m.addedNodes, ...m.removedNodes].every(mineNode))))) soon(); };
  const startWatch = () => {
    recheck();
    const html = document.documentElement;
    const all = new MutationObserver(onPage);
    all.observe(html, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-darkreader-mode", "data-darkreader-scheme", "class"] });
    setTimeout(() => all.disconnect(), 20000);
    const light = new MutationObserver(soon);
    light.observe(html, { childList: true, attributes: true, attributeFilter: ["data-darkreader-mode", "data-darkreader-scheme", "data-sp-theme"] });
    const watchHead = () => { if (document.head) light.observe(document.head, { childList: true }); };
    watchHead(); document.addEventListener("DOMContentLoaded", watchHead, { once: true });
    // BetterCanvas keeps its own <style> elements and rewrites them in place
    let watched = new Set();
    setInterval(() => {
      for (const id of ["darkcss", "gradientcss", "bettercanvas-aesthetics"]) {
        const el = document.getElementById(id);
        if (el && !watched.has(el)) { watched.add(el); light.observe(el, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class"] }); soon(); }
      }
    }, 3000);
    matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => setTimeout(recheck, 200));
  };
  if (document.documentElement) startWatch(); else document.addEventListener("readystatechange", startWatch, { once: true });
  document.addEventListener("DOMContentLoaded", recheck);
  window.addEventListener("load", recheck);

  // ---- 2. the page's shape, for a report ----
  // Parts of Canvas that CampusPilot works with, and on which pages each is expected.
  const CANVAS_PARTS = [
    ["main content", "#content", /./],
    ["dashboard", "#dashboard", /^dashboard$/],
    ["course cards", ".ic-DashboardCard", /^dashboard$/],
    ["right sidebar", "#right-side", /^(dashboard|course home)$/],
    ["Canvas To Do list", ".Sidebar__TodoListContainer, .todo-list, [data-testid='ToDoSidebar']", /^(dashboard|course home)$/],
    ["Canvas Recent Feedback", ".recent_feedback, .events_list.recent_feedback, [data-testid='RecentFeedback']", /^(dashboard|course home)$/],
    ["modules", ".context_module", /^course (modules|home)$/],
    ["module headers", ".ig-header", /^course (modules|home)$/],
    ["calendar month grid", ".fc-month-view, .fc-dayGridMonth-view, .fc-daygrid", /^calendar$/],
    ["calendar week/day grid", ".fc-time-grid, .fc-timegrid-body, .fc-timegrid", /^calendar$/],
    ["calendar agenda", ".agenda-wrapper, .agenda-container, #calendar-app .agenda", /^calendar$/],
  ];
  // CampusPilot's own changes, if they're showing.
  const OURS = [
    ["theme", "#sp-look"], ["due-soon list", "#sp-todo"], ["sidebar cards", ".sp-card"], ["course card chips", ".sp-chips"],
    ["practice buttons", ".sp-module-quiz, .sp-quiz-btn, [data-sp-quiz]"], ["calendar plan", ".sp-cal-layer, .sp-cal-dock"], ["expanded view", "#sp-expand"],
  ];
  const has = (sel) => { try { return !!document.querySelector(sel); } catch { return null; } };
  function shape() {
    const kind = pageKind();
    return {
      page: kind,
      path: pathShape(),
      loaded: document.readyState,
      paused: null,
      theme: document.documentElement.dataset.spTheme || null,
      canvasParts: Object.fromEntries(CANVAS_PARTS.filter(([, , on]) => on.test(kind)).map(([name, sel]) => [name, has(sel)])),
      campusPilotShowing: Object.fromEntries(OURS.map(([name, sel]) => [name, has(sel)])),
      width: innerWidth,
      otherThemes: window.__cpOthers.themes,
      otherTodoList: window.__cpOthers.todo,
      scheme: document.documentElement.dataset.spScheme || null,
      errorsSent: sent,
    };
  }
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.type !== "CP_PROBE") return false;
    window.__cpPaused.then((p) => reply({ ...shape(), paused: p })).catch(() => reply(shape()));
    return true;
  });
})();
