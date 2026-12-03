import { matchPlaces } from "../places.js";
import { icon } from "../../lib/icons.js";
// Settings, grouped: Account (sync and the free AI, one sign-in) · Appearance · Connections · Advanced, then Help.
import { h, state, views, send, toast, act, plural, visibleSnapshot, courseName, saveSettings, sync, toggle, seg, currentLook, rerender, revealSoon,
  fmtBytes, downloadText, today, askFileHostAccess } from "../core.js";
import { connOn, connPick, connFoundFor } from "../../lib/conn.js";
import { DEFAULT_LOOK, SWATCHES, THEMES, FONTS, isDarkTheme } from "../../lib/look.js";
import { deadlinesIcs } from "../../lib/ics.js";
import { knownHubs } from "../../lib/jupyter.js";
import { allQuestions, exportBank, importBank, putQuestions, clearPractice, allQuizzes, importQuizzes, putQuizzes } from "../../lib/quiz.js";
import { getKey, clearKey } from "../../lib/gemini.js";
import { consoleUrl } from "../../lib/gkey.js";

function group(id, title, sub, ...kids) {
  const open = state.settingsOpen === id;
  return h("details", { class: "card group", open, ontoggle: (e) => { if (e.target.open) state.settingsOpen = id; } },
    h("summary", {}, h("b", {}, title), h("small", {}, sub)), h("div", { class: "group-body" }, ...kids));
}
const sw = (key, title, sub) => toggle(title, sub, !!state.settings[key], (v) => saveSettings({ [key]: v }));
function field(key, label, type = "text", attrs = {}) {
  const id = `set-${key}`;
  return [h("label", { class: "field", for: id }, label),
    h("input", { id, type, value: state.settings[key] ?? "", ...attrs, onchange: (e) => saveSettings({ [key]: type === "number" ? Number(e.target.value) : e.target.value.trim() }, false) })];
}

// ---- Settings search ----
// Looks through what's on the Settings page itself (so it can't go out of date): group names, headings, switches,
// buttons and their descriptions.
function findSettings(root, q) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out = [], seen = new Set();
  for (const g of root.querySelectorAll("details.group")) {
    const gTitle = g.querySelector(":scope > summary b")?.textContent || "";
    let sub = "";
    const cands = [g.querySelector(":scope > summary"), ...g.querySelectorAll(".group-body .subhead, .group-body label.switch, .group-body label.field, .group-body div.field, .group-body button, .group-body summary, .group-body select, .group-body .seg, .group-body b, .group-body p, .group-body .hint, .group-body .note")].filter(Boolean);
    for (const el of cands) {
      if (el.classList.contains("subhead")) sub = el.textContent.trim();
      const text = (el.matches("select") ? el.getAttribute("aria-label") || "" : el.textContent || "").replace(/\s+/g, " ").trim();
      if (!text || !words.every((w) => text.toLowerCase().includes(w))) continue;
      if (out.some((o) => o.el.contains(el) && o.el !== g.querySelector(":scope > summary"))) continue;
      const head = (el.classList.contains("seg") ? el.getAttribute("aria-label") || sub || text : el.querySelector?.("b")?.textContent || text).trim();
      const title = head.length > 70 ? `${head.slice(0, 68)}…` : head;
      const where = [gTitle, sub && sub !== title ? sub : ""].filter(Boolean).join(" › ");
      const key = `${where}|${title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const inTitle = words.every((w) => head.toLowerCase().includes(w));
      out.push({ el, group: g, title, where: el.parentElement === g ? "" : where, rank: (el.parentElement === g ? 0 : inTitle ? 1 : 2) });
    }
  }
  return out.sort((a, b) => a.rank - b.rank).slice(0, 12);
}
function jumpTo(hit) {
  hit.group.open = true;
  for (let d = hit.el.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
  const el = hit.el.parentElement === hit.group ? hit.group : hit.el;
  setTimeout(() => { el.scrollIntoView({ block: "center", behavior: "smooth" }); el.classList.add("set-found"); setTimeout(() => el.classList.remove("set-found"), 2600); }, 60);
}
function showFound(root, box) {
  const q = (state.settingsFind || "").trim();
  if (!q) { box.replaceChildren(); return; }
  const hits = findSettings(root, q);
  // by other names ("dark mode", "pomodoro"), and features that live outside Settings
  const places = matchPlaces(q).filter((p) => !/^Settings ›/.test(p.s) || !hits.some((x) => x.rank <= 1)).slice(0, 4);
  const row = (title, where, fn) => h("button", { class: "set-hit", role: "listitem", onclick: fn }, h("b", {}, title), where ? h("small", {}, where) : null);
  box.replaceChildren(...[...hits.map((x) => row(x.title, x.where, () => jumpTo(x))), ...places.map((p) => row(p.t, p.s, () => p.run())),
    !hits.length && !places.length ? h("div", { class: "muted", style: "padding:10px 12px" }, `Nothing in Settings matches “${q}”. The magnifier at the top searches your courses.`) : null].filter(Boolean));
}

views.settings = async (root) => {
  root.replaceChildren();
  const s = state.settings;
  root.append(h("h2", { class: "page-title" }, "Settings"));
  // Search: every switch, button and heading in Settings, plus features that live elsewhere (by name).
  const found = h("div", { class: "set-results", role: "list", "aria-live": "polite" });
  const findBox = h("input", { type: "search", id: "setSearch", placeholder: "Search settings", "aria-label": "Search settings", autocomplete: "off", value: state.settingsFind || "",
    oninput: (e) => { state.settingsFind = e.target.value; showFound(root, found); } });
  root.append(h("div", { class: "set-search" }, icon("search", 16), findBox), found);
  setTimeout(() => { if (!root.isConnected) return; showFound(root, found); if (state.settingsJump) { const j = state.settingsJump; state.settingsJump = null; const hits = findSettings(root, j), hit = hits.find((x) => x.rank === 1) || hits[0]; if (hit) jumpTo(hit); } }, 350);

  // ---- Account: sync and the free AI, one sign-in ----
  root.append(await accountGroup());
  // ---- Usage: how close today's curating is to Google's daily limit (one rough number) ----
  const usage = await usageGroup();
  if (usage) root.append(usage);

  // ---- Appearance ----
  root.append(group("look", "Appearance", "Theme, colors, text size",
    await lookCard(),
    h("div", { class: "subhead" }, "Text and accessibility"),
    h("div", { class: "field", style: "margin-top:0" }, "Text size"),
    seg([["normal", "Normal"], ["large", "Large"], ["xl", "Extra large"]], s.textSize || "normal", async (v) => { await saveSettings({ textSize: v }); rerender(); }, "Text size"),
    h("div", { style: "height:6px" }),
    sw("readableFont", "Easy-to-read font", "Atkinson Hyperlegible with extra spacing, helpful for dyslexia"),
    sw("highContrast", "High contrast", "Stronger colors and borders"),
    sw("reduceMotion", "Reduce motion", "Turn off animations"),
    toggle("Sounds", "A soft tick for a right answer and a chime when you finish a round. Never during your class times.", s.sounds !== false, (v) => saveSettings({ sounds: v }))));

  // ---- Connections ----
  root.append(group("connections", "Connections", "Canvas, Gradescope, Jupyter notebooks, lecture videos, Google Calendar",
    h("div", { class: "subhead" }, "Canvas"),
    ...field("canvasUrl", "Canvas address", "url", { placeholder: "https://yourschool.instructure.com" }),
    h("details", { class: "adv" }, h("summary", {}, "Advanced: access token"),
      h("p", { class: "hint" }, "Only needed if syncing fails while you're logged in. Canvas › Account › Settings › + New Access Token. Stored only in this browser. Never share it."),
      ...field("canvasToken", "Access token", "password")),
    h("p", { class: "hint" }, "Which courses show up: Courses › Edit. To refresh, use Sync now under Account."),
    h("div", { class: "subhead" }, "Course tools"),
    h("p", { class: "hint", style: "margin-top:0" }, "CampusPilot looks at each course in Canvas and turns these on where the course uses them. Courses without them stay uncluttered. Change any course under Courses."),
    connRow("gradescope", "Gradescope", "Your submitted and graded work, and practice where you lost points", gradescopeSection),
    connRow("jupyter", "Jupyter notebooks", "Lecture notebooks from your course's JupyterHub to study, plus downloads", jupyterSection),
    videoSection(),
    calendarSection(),
    // outside tools your courses use that CampusPilot can't connect to yet: one tap tells the developer which
    await (await import("../report.js")).toolsCard().catch(() => null)));

  // ---- Advanced: everything most students never need to touch ----
  root.append(group("advanced", "Advanced", "Canvas pages, alerts, your data, video speed, API key",
    h("div", { class: "subhead" }, "On Canvas pages"),
    sw("dashTodo", "Due-soon list on the dashboard", "What's due today and this week"),
    sw("replaceTodo", "Announcements instead of Canvas's To Do", "Recent announcements, unread first"),
    sw("replaceFeedback", "Recent grades instead of Recent Feedback", "New grades with scores; click to see your submission"),
    sw("hideDone", "Hide items I check off", "Only affects CampusPilot, not Canvas"),
    sw("lectureButtons", "Practice buttons on lectures", "On lecture pages, slides and each module"),
    h("p", { class: "hint" }, "Grades and due counts on course cards are under Appearance."),
    h("div", { class: "subhead" }, "Alerts"),
    ...(await alertsSection()),
    h("div", { class: "subhead" }, "Your data"),
    savedFilesRow(),
    ...(chrome.runtime.getManifest().key ? [] : [toggle("Keep an activity log", "A short record of what CampusPilot did (which lectures it read and curated, errors, buttons you tapped), kept on this computer. It's only sent if you include it in a problem report. Never lecture contents, grades, passwords or keys.",
      state.settings.activityLog !== false, async (v) => { await saveSettings({ activityLog: v }); if (!v) await send("DEV_LOG_CLEAR").catch(() => {}); })]),
    ...dataSection(),
    await keySection(),
    ...devLogRows(),
    h("div", { class: "subhead" }, "Video speed"),
    toggle("Video speed control", "Speed up lecture videos you can't skip, up to 16x, on any site", state.settings.videoSpeedOn === true, async (on, e) => {
      if (on && !(await chrome.permissions.request({ origins: ["https://*/*", "http://*/*"] }).catch(() => false))) { e.target.checked = false; toast("Chrome needs to let CampusPilot add the speed control on video sites.", { log: false }); return; }
      await saveSettings({ videoSpeedOn: on });
      toast(on ? "Video speed is on. Open any video: a small control appears in its corner (S slower, D faster, R reset)." : "Video speed is off.", { ms: on ? 7000 : 2500 });
    }),
    h("div", { class: "version-row", style: "justify-content:flex-start;padding:6px 0 0" }, h("button", { class: "linkish", onclick: async () => {
      const { termsOfUse } = await import("../terms.js");
      const dlg = document.querySelector("#sheet");
      dlg.replaceChildren(h("div", { class: "sheet-in" }, termsOfUse({ onAccept: () => dlg.close(), onClose: () => dlg.close() })));
      if (!dlg.open) dlg.showModal();
    } }, "Terms of Use"))));
  // ---- Help & feedback (always visible, not folded) ----
  root.append(h("div", { class: "card help-card" }, h("div", { class: "row" },
    h("div", { class: "grow" }, h("b", {}, "Help & feedback"), h("div", { class: "meta desc" }, "Something not working, or an idea? It goes straight to CampusPilot's developer.")),
    h("button", { class: "btn small", onclick: () => import("../report.js").then((m) => m.openReport()) }, "Report a problem"))));

  // ---- Version and updates ----
  const upd = h("small", { class: "hint" });
  root.append(h("div", { class: "version-row" },
    h("button", { class: "linkish", onclick: () => import("../features.js").then((m) => m.openFeatures()) }, "What CampusPilot does"),
    h("button", { class: "linkish", onclick: () => import("../tour.js").then((m) => m.startTour()) }, "Show the tour")));
  root.append(h("div", { class: "version-row" }, h("span", {}, `CampusPilot ${chrome.runtime.getManifest().version} · `,
      h("a", { href: "https://campuspilot.clabianco.fyi/changelog.html", target: "_blank", rel: "noopener" }, "What's new")),
    h("button", { class: "linkish", onclick: async (e) => {
      const b = e.currentTarget; b.disabled = true; upd.textContent = "Checking…";
      const r = await send("UPDATE_CHECK").catch((err) => ({ status: "error", error: err.message }));
      upd.textContent = r.status === "update_available" ? `Version ${r.version || "new"} found. It installs by itself in a moment (CampusPilot restarts when nothing is in progress).`
        : r.status === "no_update" ? "You have the latest version."
        : r.status === "throttled" ? "Chrome already checked recently. It checks on its own every few hours and installs updates automatically."
        : "Chrome installs updates automatically every few hours. (Copies loaded from a folder don't update.)";
      b.disabled = false;
    } }, "Check for updates")), upd);
};

async function alertsSection() {
  const s = state.settings;
  const can = await chrome.permissions.contains({ permissions: ["notifications"] }).catch(() => false);
  return [
    h("p", { class: "muted desc", style: "margin-top:0" }, "Home shows what changed since you last looked: due dates that moved, new work, new grades and exam dates."),
    toggle("Notify me about important changes", "A due date moved earlier, new work due within a week, or an exam date changed", can && s.alertsNotify !== false, async (v, e) => {
      if (v && !(await chrome.permissions.request({ permissions: ["notifications"] }).catch(() => false))) { e.target.checked = false; return; }
      await saveSettings({ alertsNotify: v, alertsAsked: true }); rerender();
    }),
    can && s.alertsNotify !== false ? toggle("Also when a grade is posted", "", !!s.alertsGrades, (v) => saveSettings({ alertsGrades: v })) : null,
    h("p", { class: "hint" }, "The focus timer's chime and notification are in the timer itself."),
  ].filter(Boolean);
}
// ---------- Optional connections: a tick to turn each on, then which courses ----------
// One connection: the courses it's on for. CampusPilot ticks the courses where it found the connection; the student
// can tick or untick any course, and that choice stays.
function connRow(kind, title, sub, details) {
  const st = state.settings;
  const courses = visibleSnapshot()?.courses || [];
  const onIds = courses.filter((c) => connOn(st, kind, c.id)).map((c) => c.id);
  const scanned = Array.isArray(st.connFound?.[kind]);
  const status = !scanned ? "Looking at your courses…" : onIds.length ? `On for ${onIds.map((id) => courseName(id)).join(", ")}` : "Not found in your courses";
  const box = h("div", { class: "conn" + (onIds.length ? " on" : ""), "data-kind": kind },
    h("div", { class: "conn-head" },
      h("span", { class: "grow" }, h("b", {}, title), h("small", {}, status), h("small", { class: "desc" }, sub))));
  const list = h("details", { class: "conn-courses" }, h("summary", {}, "Courses"),
    h("p", { class: "muted desc", style: "margin:4px 0" }, `Ticked automatically for courses where CampusPilot finds ${title} in Canvas. Tick or untick any course; your choice stays.`),
    h("div", { class: "checks" }, courses.map((c) => h("label", {},
      h("input", { type: "checkbox", checked: connOn(st, kind, c.id), onchange: async (e) => {
        const on = e.target.checked;
        if (on && kind === "gradescope" && !(await chrome.permissions.request({ origins: ["https://www.gradescope.com/*"] }).catch(() => false))) { e.target.checked = false; return; }
        await saveSettings({ conn: connPick(state.settings, kind, c.id, on) });
        state.gsCache = {}; state.lectureCache = {}; rerender();
        if (on) import("../core.js").then((m) => m.refreshAfterConnect(kind)); // refresh and check right away
      } }),
      h("span", { class: "grow" }, c.name, connFoundFor(st, kind, c.id) ? h("small", { class: "muted" }, " · found") : null)))),
    h("button", { class: "linkish", style: "margin-top:6px", onclick: async (e) => { e.currentTarget.disabled = true; e.currentTarget.textContent = "Looking…"; await send("CONN_SCAN", { force: true }).catch(() => {}); await sync().catch(() => {}); rerender(); } }, "Look again"));
  list.addEventListener("toggle", () => { if (list.open) revealSoon(`.conn[data-kind="${kind}"] .conn-courses`); });
  box.append(list);
  if (onIds.length) box.append(h("div", { class: "conn-body" }, details()));
  return box;
}

// ---------- Calendar ----------
function calendarSection() {
  const oauthReady = !chrome.runtime.getManifest().oauth2?.client_id?.startsWith("YOUR_");
  return h("div", {},
    h("div", { class: "subhead" }, "Google Calendar"),
    !oauthReady ? h("p", { class: "hint", style: "margin-top:0" }, "Not set up in this copy of CampusPilot. You don't need it: deadlines and your Study schedule can give you a calendar file for any app.")
      : state.gcal.connected
        ? h("div", {}, h("div", { class: "row" }, h("div", { class: "grow" }, "Connected", state.gcal.email ? h("div", { class: "meta" }, state.gcal.email) : null),
            act("Disconnect", async () => { await send("GCAL_DISCONNECT"); state.gcal = { connected: false }; rerender(); }, { cls: "btn small secondary" })),
          h("div", { class: "actions" },
            act("Add deadlines", async () => { const r = await send("GCAL_PUSH_DEADLINES"); toast(`Added ${r.count} deadlines`); }, { cls: "btn small soft", busyLabel: "Adding…" }),
            act("Remove deadlines", async () => { const r = await send("GCAL_REMOVE", { kind: "deadline" }); toast(`Removed ${r.count} deadline events`); }, { cls: "btn small soft" })),
          h("p", { class: "hint" }, "To keep your class times and study plan in Google Calendar, turn it on in your Study schedule."))
        : h("div", {}, h("p", { class: "muted desc", style: "margin-top:0" }, "Adds your deadlines, class times and planned study to your own calendar. CampusPilot only changes the events it adds."),
          act("Connect Google Calendar", async () => { await send("GCAL_CONNECT"); state.gcal = await send("GCAL_STATUS"); toast("Google Calendar connected"); rerender(); }, { cls: "btn small block", busyLabel: "Opening Google…" })),
    h("button", { class: "btn small soft block", style: "margin-top:8px", onclick: () => {
      if (!state.snapshot) return toast("Sync Canvas first.", { error: true });
      downloadText(`canvas-deadlines-${today()}.ics`, deadlinesIcs(state.snapshot), "text/calendar"); toast("Open the file to import into any calendar app.");
    } }, "Download deadlines as a calendar file"));
}

// ---------- JupyterHub ----------
// Each course has its own hub, set on the course's Files page. Here: which hubs are in use, and by which courses.
function jupyterSection() {
  const s = state.settings;
  const box = h("div", { style: "margin-top:10px" }, h("div", { class: "field" }, "Hubs"));
  const hubs = knownHubs(s);
  const host = (u) => { try { return new URL(u).host; } catch { return u; } };
  if (!hubs.length) {
    box.append(h("p", { class: "muted desc", style: "margin-top:0" }, "For classes with notebooks. Each course can use its own hub: open the course's Files page and CampusPilot finds it from the course's “Open in Jupyter” links, or you type it in once. No password or token needed."));
    return box;
  }
  const map = s.jupyterHubs || {}, folders = s.jupyterCourseFolders || {};
  const coursesOn = (hub) => Object.entries(map).filter(([, x]) => x === hub).map(([id]) => courseName(Number(id) || id))
    .concat(hub === s.jupyterUrl ? Object.keys(folders).filter((id) => !map[id] && folders[id]?.length).map((id) => courseName(Number(id) || id)) : []);
  for (const hub of hubs) {
    const used = coursesOn(hub);
    box.append(h("div", { class: "row", style: "margin-bottom:6px" },
      h("div", { class: "grow" }, host(hub), h("div", { class: "meta" }, used.length ? used.join(", ") : "No course picked yet")),
      h("button", { class: "btn small secondary", onclick: async () => {
        const m = { ...map }, f = { ...folders };
        for (const [id, x] of Object.entries(m)) if (x === hub) { delete m[id]; delete f[id]; }
        if (s.jupyterUrl === hub) for (const id of Object.keys(f)) if (!map[id]) delete f[id];
        await saveSettings({ jupyterHubs: m, jupyterCourseFolders: f, jupyterUrl: s.jupyterUrl === hub ? "" : s.jupyterUrl });
        delete state.jup[hub]; rerender();
      } }, "Disconnect")));
  }
  const extra = h("input", { type: "url", placeholder: "Paste a course “git-pull” link", "aria-label": "Add a course link" });
  box.append(
    h("div", { class: "row" }, h("div", { class: "grow" }, extra), h("button", { class: "btn small secondary", onclick: async () => {
      const url = extra.value.trim();
      let ok = false; try { ok = /git-pull/.test(url) && hubs.some((x) => new URL(url).host === new URL(x).host); } catch { /* not a URL */ }
      if (!ok) return toast("That isn't a git-pull link for one of your hubs.", { error: true });
      await saveSettings({ jupyterPullLinks: [...new Set([...(s.jupyterPullLinks || []), url])] }); for (const k in state.jup) state.jup[k].links = null; extra.value = ""; toast("Link added");
    } }, "Add")),
    ...((s.jupyterPullLinks || []).length ? [h("div", { class: "hint" }, `${plural(s.jupyterPullLinks.length, "link")} you added`)] : []));
  return box;
}

// ---------- Account: practice (Google) and sync ----------
async function accountGroup() {
  const { syncReady, signInAll } = await import("../account.js");
  const st = state.sync || {};
  const rec = await getKey();
  const ago = (t) => { const m = Math.round((Date.now() - t) / 6e4); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
  const body = [];
  const { ownOther } = await import("../../lib/gemini.js");
  // practice: on or off, and one button either way
  body.push(h("div", { class: "row" },
    h("div", { class: "grow" }, h("b", {}, rec?.key ? "Practice is on" : "Practice is off"),
      h("div", { class: "meta" }, !rec?.key ? "Turn it on to get practice for every lecture" : ownOther(rec) ? "Using your own API key (Advanced)" : "Connected to Google · free")),
    rec?.key ? null : h("button", { class: "btn small", onclick: () => import("../aisetup.js").then((m) => m.openAiSetup()) }, "Turn on")));
  // sync
  const signedIn = !!st.account;
  body.push(h("div", { class: "subhead" }, "Sync"));
  if (!signedIn) {
    const signIn = (e) => {
      const b = e.currentTarget; b.disabled = true; b.textContent = "Signing in…";
      signInAll({ hasKey: !!rec?.key }).then(async () => {
        rerender();
        // a new computer: everything the synced settings use needs Chrome's OK here too, asked for in one go
        const { accessCard } = await import("../access.js");
        const card = await accessCard({ onDone: () => { document.querySelector("#sheet")?.close(); rerender(); } });
        if (!card) return toast("Signed in. Sync is on.", { ms: 5000 });
        const dlg = document.querySelector("#sheet");
        dlg.replaceChildren(h("div", { class: "sheet-in" }, h("div", { class: "sheet-head" }, h("div", { class: "grow" }, h("b", {}, "Signed in. Sync is on."))), card));
        if (!dlg.open) dlg.showModal();
      })
        .catch((err) => { toast(err.message, { error: true }); b.disabled = false; b.textContent = "Sign in to sync"; });
    };
    body.push(syncReady()
      ? [h("p", { class: "muted desc", style: "margin-top:0" }, "Keep your practice, progress and settings the same on every computer."),
        h("button", { class: "btn small block google-btn", onclick: signIn }, h("span", { class: "g-mark", "aria-hidden": "true" }, "G"), "Sign in to sync")]
      : h("p", { class: "muted" }, "Sync isn't available in this copy of CampusPilot."));
    body.push(h("button", { class: "btn small soft block", style: "margin-top:8px", onclick: (e) => sync(e.currentTarget) }, "Refresh from Canvas"));
  } else {
    body.push(
      h("div", { class: "row" }, h("div", { class: "grow" }, h("b", {}, st.account.email || "Signed in"),
        h("div", { class: "meta" }, st.state?.at ? `Synced ${ago(st.state.at)}` : "Not synced yet"))),
      h("div", { class: "actions" },
        act("Sync now", async () => {
          await sync().catch(() => {});
          await send("SYNC_NOW"); state.sync = await send("SYNC_STATUS"); state.bank = null; toast("Synced"); rerender();
        }, { cls: "btn small", ico: "refresh", busyLabel: "Syncing…" }),
        act("Sign out", async () => { if (!confirm("Sign out? Your data stays on this computer and in your Drive.")) return; await send("SYNC_SIGN_OUT"); state.sync = await send("SYNC_STATUS"); rerender(); }, { cls: "btn small secondary" })));
  }
  const sub = [rec?.key ? "Practice on" : "Practice off", signedIn ? "sync on" : null].filter(Boolean).join(" · ");
  return group("sync", "Account", sub, ...body.flat());
}

// Settings › Advanced: the key itself, or the student's own key for any service. Small and quiet.
async function keySection() {
  const rec = await getKey();
  const { ownOther } = await import("../../lib/gemini.js");
  const { keyKind, originsFor, PRESETS } = await import("../../lib/otherai.js");
  const box = h("div", {}, h("div", { class: "subhead" }, "Your API key"));
  if (rec?.key) box.append(h("div", { class: "row" },
    h("div", { class: "grow" }, h("b", {}, ownOther(rec) ? `${PRESETS[rec.provider]?.name || "Your service"}${rec.model ? ` · ${rec.model}` : ""}` : rec.source === "google" ? "Google key “campuspilot”" : "Google key"),
      h("div", { class: "meta" }, `Ends in …${String(rec.key).slice(-4)}`)),
    rec.project ? h("a", { class: "linkish", href: consoleUrl(rec.project), target: "_blank", rel: "noopener" }, "Google Cloud") : null,
    h("button", { class: "linkish", onclick: async () => {
      if (!confirm("Remove the key? Practice stops until you turn it on again.")) return;
      await clearKey(); await saveSettings({ aiProvider: "" });
      toast("Key removed.", { ms: 5000 }); rerender();
    } }, "Remove")));
  const key = h("input", { type: "password", placeholder: "Paste any API key", "aria-label": "API key", autocomplete: "off", spellcheck: "false" });
  const model = h("input", { type: "text", placeholder: "Model name (for keys from other services)", "aria-label": "Model name" });
  const base = h("input", { type: "text", placeholder: "Service address (optional)", "aria-label": "Service address" });
  const status = h("div", { class: "hint", role: "status" });
  box.append(h("details", { class: "adv" }, h("summary", {}, rec?.key ? "Use a different key" : "Use your own API key"),
    h("p", { class: "hint" }, "Works with Google, OpenAI, Anthropic and services that work like OpenAI's. Keys from other services can't read slide images or handwriting, so some features may not work as expected."),
    key, model, base,
    act("Use this key", async () => {
      const k = key.value.trim();
      if (!k) throw new Error("Paste a key first.");
      const kind = keyKind(k);
      if (kind === "gemini") {
        const { checkKey, setKey, ORIGINS } = await import("../../lib/gemini.js");
        await chrome.permissions.request({ origins: ORIGINS }).catch(() => false);
        const pick = await checkKey(k);
        await setKey({ key: k, source: "pasted", ...pick, modelsAt: Date.now() });
      } else {
        if (!model.value.trim()) throw new Error("Type the model name to use with this key.");
        const r = { key: k, source: "own", provider: kind, model: model.value.trim(), base: base.value.trim() || null };
        if (!(await chrome.permissions.request({ origins: originsFor(r) }).catch(() => false))) throw new Error("CampusPilot needs access to that service.");
        const { ownGenerate } = await import("../../lib/otherai.js");
        status.textContent = "Checking…";
        await ownGenerate(r, [{ role: "user", parts: [{ text: "Reply with the word ok." }] }]);
        const { setKey } = await import("../../lib/gemini.js");
        await setKey(r);
      }
      await saveSettings({ aiProvider: "gemini-key", onboarded: true, termsAccepted: state.settings.termsAccepted || Date.now() });
      toast("Key saved. Practice is on.", { ms: 5000 }); rerender();
    }, { cls: "btn small block", busyLabel: "Checking…", attrs: { style: "margin-top:6px" } }),
    status));
  return box;
}

// ---------- Usage ----------
// One rough percentage: whichever kind of request is closest to its daily limit. Nothing exact, no request counts.
async function usageGroup() {
  const rec = await getKey();
  if (!rec?.key) return null;
  const { usagePercent } = await import("../../lib/gemini.js");
  const { resetTime } = await import("../mastery.js");
  const pct = await usagePercent();
  return group("usage", "Usage", `${pct}% used today`,
    h("div", { class: "usage" },
      h("div", { class: "row" }, h("b", { class: "grow" }, "Usage today"), h("b", {}, `${pct}%`)),
      h("div", { class: "usage-bar" + (pct >= 90 ? " high" : ""), role: "progressbar", "aria-valuenow": String(pct), "aria-valuemin": "0", "aria-valuemax": "100", "aria-label": "Usage today" }, h("i", { style: `width:${Math.max(2, pct)}%` })),
      h("small", { class: "muted" }, `Resets at ${resetTime()}`)));
}

// ---------- Lecture videos (Panopto) ----------
function videoSection() {
  const s = state.settings;
  const box = h("div", {}, h("div", { class: "subhead" }, "Lecture videos"));
  const input = h("input", { type: "text", placeholder: "e.g. yourschool.hosted.panopto.com", value: s.videoHost || "", "aria-label": "Panopto address" });
  box.append(h("p", { class: "muted desc", style: "margin-top:0" }, "If your classes are recorded in Panopto (sometimes under a school name), CampusPilot can read the captions so recorded lectures work like slides."),
    h("div", { class: "row" }, h("div", { class: "grow" }, input),
      act("Find it", async () => { const r = await send("VIDEO_DETECT"); if (r.host) { input.value = r.host; toast(`Found ${r.host}`); } else toast("No Panopto links found in your courses. Type the address from a recording's link.", { ms: 7000 }); }, { cls: "btn small soft", busyLabel: "Looking…" })),
    h("div", { class: "actions" },
      h("button", { class: "btn small", onclick: async () => {
        let host;
        try { host = new URL(/^https?:/.test(input.value.trim()) ? input.value.trim() : `https://${input.value.trim()}`).host.toLowerCase(); } catch { return toast("That doesn't look like an address.", { error: true }); }
        if (!/panopto/.test(host) && !confirm(`${host} doesn't look like a Panopto site. Use it anyway?`)) return;
        if (!(await chrome.permissions.request({ origins: [`https://${host}/*`] }).catch(() => false))) return toast("CampusPilot needs access to that site to read captions.", { error: true });
        await saveSettings({ videoHost: host }); state.videoCache = {}; toast("Connected. Recordings show on each course's Lectures page."); rerender();
      } }, s.videoHost ? "Update" : "Connect"),
      s.videoHost ? h("button", { class: "btn small secondary", onclick: async () => { await chrome.permissions.remove({ origins: [`https://${s.videoHost}/*`] }).catch(() => {}); await saveSettings({ videoHost: "" }); state.videoCache = {}; rerender(); } }, "Disconnect") : null),
    h("p", { class: "hint" }, "Playback speed (up to 16x) is under Advanced › Video speed."));
  return box;
}

// ---------- Gradescope ----------
function gradescopeSection() {
  const GS_ORIGINS = ["https://www.gradescope.com/*"];
  const box = h("div", { style: "margin-top:10px" });
  chrome.permissions.contains({ origins: GS_ORIGINS }).then(async (ok) => {
    if (!ok) {
      box.append(h("p", { class: "muted desc", style: "margin-top:0" }, "Download your submitted work with graded copies. CampusPilot only reads, using your own Gradescope login."),
        h("button", { class: "btn small block", onclick: async () => { if (await chrome.permissions.request({ origins: GS_ORIGINS }).catch(() => false)) { state.gsCache = {}; rerender(); } } }, "Connect Gradescope"));
      return;
    }
    const all = state.gsAll;
    const { gsLastCheck } = await chrome.storage.local.get("gsLastCheck").catch(() => ({}));
    const syncedAt = gsLastCheck?.state === "ok" ? new Date(gsLastCheck.at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : null;
    box.append(h("div", { class: "row" }, h("div", { class: "grow" }, "Connected", h("div", { class: "meta desc" }, `${syncedAt ? `Last synced ${syncedAt}. ` : "Not synced yet. "}Gradescope is only read when you press Sync (it opens in a background tab for a moment).`)),
      act("Sync Gradescope", async () => {
        const snap = await send("GS_RECHECK", { force: true });
        if (snap?.courses) state.snapshot = snap;
        state.gsCache = {};
        const r = snap?.gsLastCheck;
        toast(r?.state === "login" ? "Log in to Gradescope once (it opens in a tab), then sync again." : r?.state === "ok" ? "Gradescope synced." : `Gradescope didn't answer${r?.error ? `: ${r.error}` : "."}`, { ms: 5000 });
        rerender();
      }, { cls: "btn small", ico: "refresh", busyLabel: "Syncing…" }),
      h("button", { class: "btn small secondary", onclick: async () => {
        await chrome.permissions.remove({ origins: GS_ORIGINS });
        const ids = (visibleSnapshot()?.courses || []).map((c) => c.id);
        let conn = state.settings; for (const id of ids) conn = { ...conn, conn: connPick(conn, "gradescope", id, false) };
        await saveSettings({ conn: conn.conn });
        state.gsCache = {}; state.gsAll = null; rerender();
      } }, "Disconnect")));
    if (!all) {
      box.append(act("Download everything from Gradescope…", async () => { state.gsAll = await send("GS_ALL_COURSES"); state.gsPick = new Set((state.gsAll.courses || []).map((g) => g.id)); rerender(); },
        { cls: "btn small soft block", ico: "download", busyLabel: "Loading your courses…", attrs: { style: "margin-top:8px" } }));
      return;
    }
    if (all.state === "login") {
      box.append(h("div", { class: "note" }, "Log in to Gradescope first. ", h("button", { class: "linkish", onclick: () => send("GS_LOGIN") }, "Open Gradescope"), " then try again."),
        h("button", { class: "btn small soft", onclick: () => { state.gsAll = null; rerender(); } }, "Try again"));
      return;
    }
    const terms = new Map();
    for (const g of all.courses || []) { const t = g.term || "Other"; if (!terms.has(t)) terms.set(t, []); terms.get(t).push(g); }
    const P = state.gsPick;
    box.append(h("p", { class: "muted desc" }, "Every course you pick goes into one zip, by term, course and assignment: graded copies when ready, otherwise what you turned in. Chrome asks where to save it."),
      ...[...terms].map(([term, list]) => h("div", {}, h("div", { class: "field" }, term),
        h("div", { class: "checks" }, list.map((g) => h("label", {},
          h("input", { type: "checkbox", checked: P.has(g.id), onchange: (e) => { e.target.checked ? P.add(g.id) : P.delete(g.id); } }),
          h("span", { class: "grow" }, h("b", {}, g.short), h("br"), h("small", {}, g.name))))))),
      h("div", { class: "actions" },
        act("Download selected…", async () => {
          await askFileHostAccess();
          const r = await send("GS_EXPORT_ALL", { gsIds: [...P] });
          toast(`Saved ${r.zip}: ${plural(r.added, "file")} from ${plural(r.courses, "course")}${r.failed ? `. ${plural(r.failed, "item")} couldn't be added; see “_Not included.txt”.` : "."}`, { ms: 10000 });
        }, { ico: "download", busyLabel: "Zipping…" }),
        h("button", { class: "btn small soft", onclick: () => { state.gsAll = null; rerender(); } }, "Cancel")));
  });
  return box;
}

// ---------- Data ----------

function dataSection() {
  const out = [];
  // Question bank
  const file = h("input", { type: "file", accept: "application/json,.json", hidden: true, onchange: async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    try { const text = await f.text(); const list = importBank(text); await putQuestions(list); await putQuizzes(importQuizzes(text)); state.bank = null; toast(`Imported ${plural(list.length, "question")} with their progress`); }
    catch (err) { toast(err.message || "Couldn't read that file.", { error: true }); }
  } });
  out.push(h("div", { class: "subhead" }, "Practice questions"),
    h("p", { class: "muted desc", style: "margin-top:0" }, state.sync?.account
      ? "Your questions, quizzes and progress are kept in this browser and synced to your private CampusPilot folder in Google Drive. A backup file is a copy you keep yourself."
      : "Your questions, quizzes and progress are kept in this browser. Sign in (Account) to keep them in your Google Drive too, or save a backup file to move them yourself."),
    h("div", { class: "actions" },
      act("Save backup", async () => { const list = await allQuestions(); await downloadText(`campuspilot-questions-${today()}.json`, exportBank(list, await allQuizzes()), "application/json"); toast(`Saved ${plural(list.length, "question")}`); }, { cls: "btn small secondary" }),
      h("button", { class: "btn small secondary", onclick: () => file.click() }, "Restore backup"), file),
    h("p", { class: "hint" }, "To export your Canvas courses, use Courses › Export courses."));

  // Privacy, and one place to clear things
  out.push(h("div", { class: "subhead" }, "Privacy"),
    h("p", { class: "muted desc", style: "margin-top:0" }, "Your data is kept in this browser and, if you sign in, in a private CampusPilot folder in your own Google Drive. Lecture material goes to Google to curate your practice (see Terms of Use). Nothing else leaves it unless you add events to your own calendar or send a problem report. No analytics, no tracking."),
    clearPicker());
  return out;
}

// "Clear data…": tick what to clear, then one button.
function clearPicker() {
  const signedIn = !!state.sync?.account;
  const CHOICES = [
    ["practice", "Practice questions and progress", "Every lecture's practice, question, flashcard and practice exam, and how well you know each idea. On every computer you sync with.", async () => { await clearPractice(); state.bank = null; state.queueRun = null; }],
    ["library", "What CampusPilot read from your lectures", "It reads them again when needed", async () => { await send("LIBRARY_CLEAR"); state.libraryStats = null; state.lectureCache = {}; }],
    ["files", "Lecture files saved on this computer", "Downloaded again when needed", async () => { const { clearFiles } = await import("../../lib/filecache.js"); await clearFiles(); }],
    signedIn ? ["drive", "Lecture files backed up to Google Drive", "Your study data in Drive stays", async () => { await send("DRIVE_FILES_CLEAR"); }] : null,
    ["history", "Backup and download history", "The next course backup includes everything again", async () => { await send("RESET_HISTORY"); }],
  ].filter(Boolean);
  const picked = new Set();
  const all = h("input", { type: "checkbox" });
  const go = h("button", { class: "btn small block", disabled: true, style: "margin-top:8px" }, "Clear");
  const boxes = CHOICES.map(([id, title, sub]) => h("label", {}, h("input", { type: "checkbox", onchange: (e) => { e.target.checked ? picked.add(id) : picked.delete(id); upd(); } }),
    h("span", { class: "grow" }, h("b", {}, title), h("br"), h("small", { class: "muted" }, sub))));
  const upd = () => {
    boxes.forEach((b) => { b.querySelector("input").disabled = all.checked; });
    go.disabled = !all.checked && !picked.size;
    go.textContent = all.checked ? "Clear all CampusPilot data" : picked.size ? `Clear ${plural(picked.size, "item")}` : "Clear";
  };
  all.onchange = upd;
  go.onclick = async () => {
    if (all.checked) {
      if (!confirm(`Remove all CampusPilot data from this browser, including practice progress? Canvas and your calendar aren't affected.${signedIn ? " You're signed in, so your Google Drive copy stays and comes back on the next sync; sign out first if you want a fresh start here." : ""}`)) return;
      await send("LIBRARY_CLEAR").catch(() => {}); await clearPractice().catch(() => {}); await chrome.storage.local.clear(); location.reload();
      return;
    }
    const list = CHOICES.filter(([id]) => picked.has(id));
    if (!confirm(`Clear ${list.map(([, t]) => t.toLowerCase()).join(", ")}? This can't be undone.`)) return;
    go.disabled = true; go.textContent = "Clearing…";
    for (const [, , , run] of list) await run().catch((e) => toast(e.message, { error: true }));
    toast("Cleared."); rerender();
  };
  return h("details", { class: "adv clear-pick" }, h("summary", {}, "Clear data…"),
    h("div", { class: "checks" }, ...boxes,
      h("label", { class: "clear-all" }, all, h("span", { class: "grow" }, h("b", {}, "Everything"), h("br"), h("small", { class: "muted" }, "All CampusPilot data in this browser, then a fresh start")))),
    go);
}

// ---------- Canvas look ----------
async function setLook(patch) {
  await saveSettings({ look: { ...currentLook(), ...patch } });
  const card = await lookCard();
  document.getElementById("look-card")?.replaceWith(card);
}

// The preview always shows the same example course, so every choice is easy to see.
const SAMPLE = { id: "sample", name: "Intro to Statistics", code: "PSTAT 120B", score: 91.4, grade: "A-", color: "#2d7d6e", due: 2,
  work: [["Problem Set 6", "Tomorrow"], ["Lab 4: Confidence intervals", "Fri"]] };
function lookPreview(look) {
  const dark = isDarkTheme(look.theme);
  const r = { square: 4, rounded: 12, extra: 20 }[look.radius] ?? 12;
  const accent = look.accent || (dark ? "#7ab8ff" : "#0770a3");
  const firstId = visibleSnapshot()?.courses?.[0]?.id;
  const own = firstId != null ? look.courseColors?.[firstId] : null;
  const none = own === "none";
  const color = (own && own !== "none" ? own : null) || SAMPLE.color;
  const liquidDark = look.theme === "liquid-dark", liquid = look.theme === "liquid" || liquidDark;
  const minimal = look.cardMinimal || look.cardStyle === "minimal";
  const scale = Math.min(140, Math.max(70, look.cardSize || 100)) / 100;
  const heroH = minimal ? 6 : Math.round(54 * scale);
  const overlay = { gradient: "linear-gradient(135deg, rgba(255,255,255,.28), rgba(255,255,255,0) 45%, rgba(0,0,0,.28))",
    glass: "radial-gradient(120% 90% at 0% 0%, rgba(255,255,255,.45), rgba(255,255,255,0) 55%), radial-gradient(90% 80% at 100% 100%, rgba(0,0,0,.25), rgba(0,0,0,0) 60%)" }[look.cardStyle] || "none";
  const bg = liquidDark ? "radial-gradient(180px 110px at 10% 0%, rgba(40,96,220,.42), transparent 70%), radial-gradient(160px 110px at 104% 30%, rgba(80,110,190,.26), transparent 70%), radial-gradient(220px 120px at 45% 120%, rgba(26,64,160,.34), transparent 70%), linear-gradient(180deg, #0b0d13, #050609)"
    : liquid ? "radial-gradient(180px 110px at 10% 0%, rgba(110,165,255,.5), transparent 70%), radial-gradient(160px 110px at 104% 30%, rgba(255,196,160,.45), transparent 70%), radial-gradient(220px 120px at 45% 120%, rgba(150,180,255,.42), transparent 70%), linear-gradient(180deg, #f3f6fb, #ebeef5)"
    : { dark: "#1b1c1e", midnight: "#08090a" }[look.theme] || "#f5f6f8";
  const cardBg = liquidDark ? "rgba(255,255,255,.08)" : liquid ? "rgba(255,255,255,.56)" : dark ? "#232427" : "#fff";
  const ink = dark ? "#e8eaed" : "#2d3b45";
  const font = FONTS[look.font]?.css || "Lato, system-ui, sans-serif";
  return h("div", { class: "look-preview", style: `background:${bg};font-family:${font}`, "aria-label": "Preview" },
    h("div", { class: "lp-nav", style: `background:${liquidDark ? "rgba(255,255,255,.07)" : liquid ? "rgba(28,30,38,.55)" : look.nav || (dark ? "#2a2b2e" : "#394b58")}` }, h("span"), h("span"), h("span")),
    h("div", { class: "lp-main" },
      h("div", { class: "lp-card" + (liquid ? " liquid" : "") + (liquidDark ? " dark" : ""), style: `border-radius:${r}px;background:${cardBg};${liquid ? "" : look.cardStyle === "glass" ? "box-shadow:0 10px 24px -10px rgba(0,0,0,.45)" : minimal ? "box-shadow:none;border:1px solid rgba(127,127,127,.3)" : ""};width:${Math.round(100 * Math.min(1.15, scale))}%;flex:none` },
        h("div", { class: "lp-hero", style: none
          ? `background:${liquid ? "transparent" : "linear-gradient(135deg, rgba(127,127,127,.12), rgba(127,127,127,.03))"};height:${heroH}px;border-radius:${r}px ${r}px 0 0`
          : `background-color:${color};background-image:${minimal ? "none" : liquid ? "linear-gradient(165deg, rgba(255,255,255,.6), rgba(255,255,255,.08) 42%, transparent 60%)" : overlay};opacity:${liquid && !minimal ? .62 : 1};height:${heroH}px;border-radius:${r}px ${r}px 0 0` }),
        h("div", { class: "lp-body" },
          h("div", { class: "lp-title", style: `color:${none ? ink : color}` }, SAMPLE.name.toUpperCase()),
          h("div", { class: "lp-sub", style: `color:${ink}` }, SAMPLE.code),
          h("div", { class: "lp-chips" },
            look.showGrade ? h("span", { class: "lp-chip", style: dark ? "background:#2c2f35;color:#e8eaed" : "" }, h("i", { style: `background:${color}` }), `${SAMPLE.score}% ${SAMPLE.grade}`) : null,
            look.showDue ? h("span", { class: "lp-chip due", style: dark ? "background:#3e2e14;color:#ffc46b" : "" }, `${SAMPLE.due} due this week`) : null))),
      h("div", { class: "lp-due" + (liquid ? " liquid" : "") + (liquidDark ? " dark" : ""), style: `border-radius:${Math.min(r, 14)}px;background:${cardBg};color:${ink}` },
        h("div", { class: "lp-due-head", style: `background:${dark || liquidDark ? "rgba(255,255,255,.06)" : "rgba(0,0,0,.035)"}` }, "Due soon"),
        h("div", { class: "lp-due-tabs" }, h("span", { class: "on", style: `color:${ink}` }, "This week"), h("span", {}, "All")),
        SAMPLE.work.map(([name, when]) => h("div", { class: "lp-due-row" }, h("i", { style: `background:${color}` }),
          h("span", { class: "lp-due-name" }, name), h("span", { class: "lp-due-when" }, when))),
        h("div", { class: "lp-due-foot", style: `color:${accent}` }, "See all →"))));
}

function swatchRow(current, onPick, label) {
  const custom = h("input", { type: "color", value: current || "#e0603d", "aria-label": `Custom ${label} color`, onchange: (e) => onPick(e.target.value) });
  return h("div", { class: "swatches", role: "group", "aria-label": label },
    h("button", { class: "sw-btn none" + (!current ? " on" : ""), title: "Canvas default", "aria-pressed": !current, onclick: () => onPick("") }, "↺"),
    SWATCHES.map(([name, hex]) => h("button", { class: "sw-btn" + (current?.toLowerCase() === hex ? " on" : ""), title: name, "aria-label": name, "aria-pressed": current?.toLowerCase() === hex, style: `background:${hex}`, onclick: () => onPick(hex) })),
    h("label", { class: "sw-btn custom", title: "Custom color" }, "＋", custom));
}

async function lookCard() {
  const look = currentLook();
  if (look.cardStyle === "minimal") { look.cardStyle = "classic"; look.cardMinimal = true; }
  const segL = (key, options) => seg(options, look[key], (v) => setLook({ [key]: v }));
  const tog = (key, title, sub) => toggle(title, sub, !!look[key], (v) => setLook({ [key]: v }));
  // Another extension themes Canvas (seen in the last two weeks): the choice to keep CampusPilot's theme anyway.
  const { otherTheme } = await chrome.storage.local.get("otherTheme");
  const other = otherTheme?.names?.length && Date.now() - (otherTheme.at || 0) < 14 * 864e5 ? otherTheme.names.join(" and ") : null;
  const courses = (state.snapshot?.courses || []).filter((c) => !(state.settings.hiddenCourses || []).includes(c.id));
  const courseRows = courses.map((c) => {
    const own = look.courseColors?.[c.id];
    const cur = (own && own !== "none" ? own : null) || state.snapshot?.colors?.[c.id] || "#8a8a8a";
    return h("label", { class: "course-color" + (own === "none" ? " is-none" : "") },
      h("input", { type: "color", value: cur, "aria-label": `${c.name} color`, onchange: (e) => setLook({ courseColors: { ...(look.courseColors || {}), [c.id]: e.target.value } }) }),
      h("span", { class: "grow" }, c.name, own === "none" ? h("small", { class: "muted" }, " · no color") : null),
      own !== "none" ? h("button", { class: "btn small secondary", title: "No color for this course", onclick: (e) => { e.preventDefault(); setLook({ courseColors: { ...(look.courseColors || {}), [c.id]: "none" } }); } }, "No color") : null,
      own ? h("button", { class: "btn small soft", onclick: (e) => { e.preventDefault(); const cc = { ...look.courseColors }; delete cc[c.id]; setLook({ courseColors: cc }); } }, "Reset") : null);
  });
  const more = h("details", { class: "adv more-look", style: "margin-top:10px", open: !!state.moreLookOpen, ontoggle: (e) => { state.moreLookOpen = e.target.open; } },
    h("summary", {}, "More card options"),
    h("div", { class: "slider-row" },
      h("label", { for: "cardSize" }, "Size"),
      h("input", { type: "range", id: "cardSize", min: 70, max: 140, step: 5, value: look.cardSize || 100, "aria-valuetext": `${look.cardSize || 100}%`,
        oninput: (e) => { e.target.nextSibling.textContent = `${e.target.value}%`; },
        onchange: (e) => setLook({ cardSize: Number(e.target.value) }) }),
      h("output", { for: "cardSize" }, `${look.cardSize || 100}%`)),
    tog("cardMinimal", "Minimal cards", "No picture area: a thin color strip, the course name and its buttons"),
    h("div", { class: "field" }, "Corners"),
    segL("radius", [["square", "Square"], ["rounded", "Rounded"], ["extra", "Extra round"]]),
    tog("hideCardImages", "Hide course images", "Show just the course color"),
    courseRows.length ? h("div", { class: "field" }, "Course colors") : null,
    courseRows.length ? h("div", { class: "checks" }, courseRows) : null,
    courseRows.length ? h("p", { class: "hint" }, "Only changes how cards look in your browser; your Canvas colors aren't changed.") : null,
    h("div", { class: "field" }, "Navigation bar"),
    swatchRow(look.nav, (c) => setLook({ nav: c }), "Navigation bar"),
    h("div", { class: "field" }, "Font"),
    h("select", { "aria-label": "Font", onchange: (e) => setLook({ font: e.target.value }) },
      Object.entries(FONTS).filter(([k]) => k !== "atkinson" || look.font === "atkinson").map(([k, f]) => h("option", { value: k, selected: look.font === k }, f.label))),
    h("p", { class: "hint" }, "For an easier-to-read font, turn on Easy-to-read font below."));
  return h("div", { id: "look-card" },
    h("div", { class: "subhead" }, "Theme for Canvas and CampusPilot"),
    h("p", { class: "muted desc", style: "margin-top:0" }, "Changes show on your open Canvas tabs right away. Pictures keep their real colors."),
    isDarkTheme(look.theme) ? h("div", { class: "note" }, "The title bar and light border around this panel belong to Chrome, so CampusPilot can't color them. To make them dark too, set Chrome to Dark mode. ",
      h("button", { class: "linkish", onclick: () => chrome.tabs.create({ url: "chrome://settings/appearance" }) }, "Open Chrome's appearance settings")) : null,
    lookPreview(look),
    h("div", { class: "seg wrap", role: "group", "aria-label": "Theme" }, THEMES.map(([v, l]) => h("button", { "aria-pressed": look.theme === v, onclick: () => setLook({ theme: v }) }, l))),
    other ? tog("withOthers", `Keep CampusPilot's theme on Canvas alongside ${other}`, `Off: while ${other} themes Canvas, CampusPilot's Canvas theme steps aside so the two don't clash (this panel keeps its look, and CampusPilot's lists and buttons on Canvas match ${other}'s colors).`) : null,
    h("div", { class: "field" }, "Accent color (links, buttons)"),
    swatchRow(look.accent, (c) => setLook({ accent: c }), "Accent"),
    h("div", { class: "field" }, "Course cards"),
    segL("cardStyle", [["classic", "Classic"], ["gradient", "Gradient"], ["glass", "Glass"]]),
    tog("showGrade", "Show my grade on cards"),
    tog("showDue", "Show what's due this week on cards"),
    more,
    h("button", { class: "btn small soft block", style: "margin-top:12px", onclick: () => setLook({ ...DEFAULT_LOOK, courseColors: {} }) }, "Reset to Canvas defaults"));
}

// Lecture files kept on this computer (lib/filecache.js) and their copies in Google Drive. Clearing them: Clear data….
function savedFilesRow() {
  const box = h("div", { class: "saved-files", style: "margin-top:6px" });
  const draw = async () => {
    const { fileStats } = await import("../../lib/filecache.js");
    const s = await fileStats().catch(() => ({ count: 0, bytes: 0 }));
    const rows = [h("div", {}, h("b", {}, "Lecture files saved on this computer"),
      h("div", { class: "meta" }, s.count ? `${plural(s.count, "file")}, ${fmtBytes(s.bytes)}. Every lecture file CampusPilot reads is kept (never videos), so slides open even when Canvas won't hand them over again.` : "None yet. Each lecture file CampusPilot reads is kept here (never videos)."))];
    // The copies in Google Drive (sync on): shared by every computer signed in to sync.
    const { syncAccount } = await chrome.storage.local.get("syncAccount");
    if (!syncAccount) rows.push(h("div", { class: "meta", style: "margin-top:6px" }, "Sign in under Settings › Account and these files are also backed up to your Google Drive, so your other computers have them too."));
    else {
      const d = await send("DRIVE_FILES_INFO").catch(() => null);
      rows.push(h("div", { style: "margin-top:8px" }, h("b", {}, "Backed up to your Google Drive"),
        h("div", { class: "meta" }, d ? `${plural(d.count, "file")}, ${fmtBytes(d.bytes)}, in CampusPilot's private app folder (it doesn't show in your Drive, but counts toward your storage; up to 2 GB). Your other computers get them from here.` : "Couldn't check right now.")));
    }
    box.replaceChildren(...rows);
  };
  draw();
  return box;
}

// Developer log (developer build only): everything curating, Google requests and lecture loading did, to send back.
function devLogRows() {
  if (!chrome.runtime.getManifest().key) return [];
  const name = () => `campuspilot-log-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.txt`;
  return [
    h("div", { class: "subhead" }, "Developer log"),
    h("p", { class: "hint" }, "A detailed record of what CampusPilot did: every curating step, each Google request (model, time, tokens, why it stopped), every question thrown away and why, with Google's full reply for rounds that lost most of theirs, Canvas and Drive reads, syncs, and every button you tapped. No keys, tokens, passwords or lecture text. Press Clear, do the thing that goes wrong, then Download log and send it to the developer."),
    h("div", { class: "actions" },
      act("Download log", async () => { const text = await send("DEV_LOG"); await downloadText(name(), text, "text/plain"); }, { cls: "btn small", busyLabel: "Preparing…" }),
      act("Copy log", async () => { await navigator.clipboard.writeText(await send("DEV_LOG")); toast("Log copied."); }, { cls: "btn small soft" }),
      act("Clear", async () => { await send("DEV_LOG_CLEAR"); toast("Log cleared. Do the thing that goes wrong, then download it."); }, { cls: "btn small soft" })),
    toggle("Test mode", "Curating answers with made-up practice instead of asking Google, so loading, progress, closing Chrome and resuming can be tried without spending any usage. Use Start over on lectures curated this way afterwards.", state.settings.devTestMode === true, async (v) => {
      await saveSettings({ devTestMode: v });
      toast(v ? "Test mode on. Curating won't use Google." : "Test mode off. Curating uses Google again.");
    }),
  ];
}
