// Home: four things only. A greeting with one line, Study now (with today's plan inside it), Next up (what's due,
// with new and moved items marked), and the exam countdown when an exam is within two weeks. Gradescope only shows up
// when it needs the student. Everything else lives where it belongs (announcements in each course, video speed and
// tools in Settings); the weekly recap and "what's new" are a one-time toast.
import { lecturesFor, doneButton, refreshAfterConnect } from "../core.js";
import { h, state, views, send, toast, act, plural, relDue, shortDate, visibleSnapshot, openCourse, sync, saveSettings, empty, downloadText, today, courseColor, DAY, rerender } from "../core.js";
import { bank } from "../sheet.js";
import { openWork } from "../../lib/packs.js";
import { deadlinesIcs } from "../../lib/ics.js";
import { isDue } from "../../lib/quiz.js";
import { icon } from "../../lib/icons.js";
import { connOn, connPick } from "../../lib/conn.js";
const gsInTab = () => chrome.tabs.create({ url: chrome.runtime.getURL(`sidepanel/permit.html?${new URLSearchParams({ origins: "https://www.gradescope.com/*", name: "Gradescope" })}`) });
let gsAskedAt = 0; // when Today last asked Gradescope what is turned in
import { weekEvents, mondayOf, ymd, niceTime, toMin, emptyWeek } from "../../lib/schedule.js";

// ---------- today's classes and study time (from My week), for the Today card ----------
async function todaySchedule() {
  const week = { ...emptyWeek(), ...((await chrome.storage.local.get("week")).week || {}) };
  const courses = visibleSnapshot()?.courses || [];
  const has = !!((week.blocks || []).length || Object.values(week.classes || {}).some((c) => c.meetings?.length));
  if (!has) return { has, rows: [] };
  const now = new Date(), key = ymd(now), nowMin = now.getHours() * 60 + now.getMinutes();
  const terms = Object.fromEntries(courses.map((c) => [c.id, { start: c.term_start ? ymd(new Date(c.term_start)) : null, end: c.term_end ? ymd(new Date(c.term_end)) : null }]));
  const evs = weekEvents(week, mondayOf(now), { courses, terms }).filter((e) => e.date === key && e.type !== "choose").sort((a, b) => toMin(a.start) - toMin(b.start));
  const name = (id) => { const c = courses.find((x) => x.id === id); return c ? c.code || c.name : ""; };
  const rows = evs.map((e) => {
    const past = toMin(e.end) <= nowMin, nowOn = toMin(e.start) <= nowMin && nowMin < toMin(e.end);
    return { start: e.start, end: e.end, type: e.type, node: h("div", { class: `sched-row${past ? " past" : ""}${nowOn ? " now" : ""}`, style: e.courseId ? `--c:${courseColor(e.courseId)}` : "" },
      h("span", { class: "plan-gap", "aria-hidden": "true" }),
      h("span", { class: "sched-time", title: `${niceTime(e.start)}–${niceTime(e.end)}` }, niceTime(e.start)),
      h("span", { class: `sched-bar ${e.type}` }),
      h("span", { class: "grow" }, e.type === "study" ? h("b", {}, "Study time") : [h("b", {}, `${name(e.courseId)} ${e.meeting.label}`), e.meeting.location ? h("small", {}, ` · ${e.meeting.location}`) : null]),
      nowOn ? h("span", { class: "pill now" }, "Now") : null) };
  });
  return { has, rows };
}

// Exam prep: a course quiz on the lectures this exam covers.
async function prepFor(exam, allExams) {
  const { examLectures } = await import("../../lib/examplan.js");
  const lectures = await lecturesFor(exam.courseId).catch(() => []);
  const keys = examLectures(exam, allExams.filter((x) => x.courseId === exam.courseId), lectures).map((l) => l.key);
  (await import("../coursequiz.js")).openCourseQuiz(exam.courseId, { preselect: keys.length ? keys : null });
}

async function pushDeadlines() {
  if (state.gcal.connected) { const r = await send("GCAL_PUSH_DEADLINES"); toast(`Added ${r.count} deadlines to Google Calendar`); }
  else { await downloadText(`canvas-deadlines-${today()}.ics`, deadlinesIcs(state.snapshot), "text/calendar"); toast("Open the downloaded file to add deadlines to your calendar.", { ms: 7000 }); }
}

// Canvas sites CampusPilot can spot in your open tabs (custom school domains are typed in instead).
const NOT_CANVAS = /^(www|community|status|help|guides|canvas-docs|developerdocs|sso)\./i;
async function findCanvasTabs() {
  const tabs = await chrome.tabs.query({ url: "https://*.instructure.com/*" }).catch(() => []);
  const origins = [...new Set(tabs.map((t) => { try { return new URL(t.url).origin; } catch { return null; } }).filter((o) => o && !NOT_CANVAS.test(new URL(o).host)))];
  return origins;
}
async function connectCanvas(url) {
  if (!url.endsWith(".instructure.com")) {
    const ok = await chrome.permissions.request({ origins: [url + "/*"] });
    if (!ok) throw new Error("CampusPilot needs permission to read your Canvas site.");
  }
  await saveSettings({ canvasUrl: url });
  try { state.snapshot = await send("SYNC"); }
  catch (e) { await saveSettings({ canvasUrl: "" }); throw new Error(`Couldn't read your courses from ${new URL(url).host}. Make sure you're logged in to Canvas in a tab, then try again.`); }
  toast(`Connected. Found ${plural(state.snapshot.courses.length, "course")}.`);
  rerender();
}
let watchingTabs = false;
const autoTried = new Set();
let autoError = "";

function welcome(root) {
  const step = state.settings.canvasUrl ? 2 : 1;
  if (step === 1) {
    // Notice Canvas being opened in another tab while this screen is showing.
    if (!watchingTabs) {
      watchingTabs = true;
      chrome.tabs.onUpdated.addListener((id, info, tab) => {
        if (info.status === "complete" && /^https:\/\/[^/]+\.instructure\.com\//.test(tab.url || "") && !state.settings.canvasUrl && state.tab === "today") { autoTried.clear(); rerender(); } // e.g. just logged in: try again
      });
    }
    const box = h("div", { class: "card", style: "text-align:left" },
      h("h3", { style: "margin:0 0 4px" }, "Connect Canvas"),
      h("p", { class: "muted", style: "margin:0" }, "Looking for Canvas in your open tabs…"));
    const manual = (open = false) => {
      const input = h("input", { type: "url", id: "welcomeUrl", placeholder: "https://canvas.yourschool.edu", "aria-label": "Canvas address" });
      return h("details", { class: "adv", open },
        h("summary", {}, "Type your Canvas address instead"),
        h("p", { class: "hint", style: "margin-top:4px" }, "Use the address you see when you're logged in to Canvas, like yourschool.instructure.com or canvas.yourschool.edu."),
        input, h("div", { style: "height:8px" }),
        act("Connect", async () => {
          let url;
          try { url = new URL(/^https?:/.test(input.value.trim()) ? input.value.trim() : `https://${input.value.trim()}`).origin; } catch { throw new Error("That doesn't look like a web address."); }
          await connectCanvas(url);
        }, { cls: "btn block", busyLabel: "Connecting…" }));
    };
    findCanvasTabs().then((found) => {
      const body = [];
      // Exactly one Canvas open: connect right away (once; if it fails, show why and let them retry or type it).
      if (found.length === 1 && !autoTried.has(found[0])) {
        autoTried.add(found[0]);
        box.replaceChildren(box.firstChild, h("p", { class: "muted", style: "margin:0" }, `Found ${new URL(found[0]).host}. Connecting…`));
        connectCanvas(found[0]).catch((e) => { autoError = e.message; rerender(); });
        return;
      }
      if (autoError) body.push(h("p", { class: "hint", style: "margin:0 0 8px;color:var(--bad)" }, autoError));
      if (found.length) {
        body.push(h("p", { class: "muted", style: "margin:0 0 10px" }, found.length === 1 ? "Found Canvas in one of your tabs:" : "Found these Canvas sites in your tabs. Pick yours:"),
          ...found.map((o) => act(`Connect ${new URL(o).host}`, () => connectCanvas(o), { cls: "btn block", busyLabel: "Connecting…", attrs: { style: "margin-bottom:6px" } })),
          manual(false));
      } else {
        body.push(h("p", { class: "muted", style: "margin:0 0 6px" }, "Open Canvas in a tab and log in like you normally do. CampusPilot will spot it here automatically."),
          h("div", { class: "hint", style: "margin:0 0 10px" }, "Waiting for Canvas…"),
          manual(false));
      }
      box.replaceChildren(box.firstChild, ...body);
    });
    root.append(h("div", { class: "welcome" },
      h("div", { class: "big", "aria-hidden": "true" }, h("img", { src: "../icons/icon128.png", alt: "", width: 64, height: 64 })),
      h("h2", {}, "Welcome to CampusPilot"),
      h("p", { class: "muted" }, "Practice from your lectures, what's due, and a study plan, right next to Canvas."),
      box));
    return;
  }
}

// Today is built off-screen and swapped in at the end, so two redraws that overlap (a sync finishing while the AI
// list changes) can't both add their cards to the page.
let todaySeq = 0;
views.today = async (root) => {
  const seq = ++todaySeq;
  const draft = document.createElement("div");
  try { await buildToday(draft); }
  finally { if (seq === todaySeq) root.replaceChildren(...draft.childNodes); }
  // The first-run tour starts once the courses are in (right after connecting Canvas, too).
  if (!tourChecked && !state.worker && state.snapshot?.courses?.length) { tourChecked = true; setTimeout(() => import("../tour.js").then((m) => m.maybeTour()).catch(() => {}), 800); }
};
let tourChecked = false;
async function buildToday(root) {
  root.replaceChildren();
  if (!state.settings.canvasUrl) return welcome(root);
  const s = state.snapshot;
  const hour = new Date().getHours();
  if (!s) { root.append(h("div", { class: "hello" }, hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening"), empty("refresh", "Getting your courses from Canvas…")); sync(); return; }
  onceToasts().catch(() => {});

  const snap = visibleSnapshot();
  const work = openWork(snap, { daysAhead: 30 });
  const overdue = work.filter((a) => a.overdue).length;
  const week = work.filter((a) => !a.overdue && Date.parse(a.due_at) <= Date.now() + 7 * DAY).length;
  const allExams = await send("ALL_EXAMS", { past: true }).catch(() => []);
  const nextExam = allExams.find((e) => Date.parse(e.date) > Date.now() - 6 * 3600e3);
  const days = nextExam ? Math.max(0, Math.round((new Date(String(nextExam.date).slice(0, 10) + "T12:00:00") - new Date(new Date().toDateString() + " 12:00")) / DAY)) : null;

  // 1. greeting, and one line
  const bits = [
    overdue ? h("span", { class: "bad-text" }, `${overdue} overdue`) : null,
    week ? `${plural(week, "thing")} due this week` : overdue ? null : "Nothing due this week",
    nextExam && days <= 21 ? `${nextExam.title} ${days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`}` : null,
  ].filter(Boolean);
  root.append(h("div", { class: "hello-block" },
    h("div", { class: "hello" }, hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening"),
    h("div", { class: "hello-line" }, bits.flatMap((b, i) => (i ? [" · ", b] : [b])))));

  // the morning of an exam: one calm card first, in place of that exam's countdown row
  const px = await import("../practiceexam.js");
  const examDay = await px.examDayCard(allExams).catch(() => null);
  if (examDay) root.append(examDay);

  // a computer that still needs Chrome's OK for things the synced settings use: one card, one prompt
  const access = await import("../access.js").then((m) => m.accessCard({ onDone: () => rerender() })).catch(() => null);
  if (access) root.append(access);

  // Gradescope, only when it needs the student
  const gs = access ? null : await gradescopeCard(work.slice(0, 7));
  if (gs) root.append(gs);

  // 2. Study now, with today's plan inside it
  root.append(await studyNowCard());

  // 3. Next up
  root.append(await nextUpCard(work));

  // 4. exam countdown: only when an exam is within two weeks
  const examsCard = await px.examsCard(allExams, { days: 14, skipToday: true }).catch(() => null);
  if (examsCard) root.append(examsCard);

  root.append(h("div", { class: "muted home-foot" }, `Updated ${new Date(s.fetched_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · `,
    h("button", { class: "linkish", onclick: (e) => sync(e.currentTarget) }, "Refresh")));
}

// Study now: one big button; today's plan (classes and study sittings) and the week's progress live inside it.
async function studyNowCard() {
  const all = await bank();
  const hidden = new Set(state.settings.hiddenCourses || []);
  const due = all.filter((q) => !hidden.has(q.courseId) && q.seen && isDue(q));
  const { checklists = {} } = await chrome.storage.local.get("checklists");
  const any = due.length || Object.values(checklists).some((r) => r.ready !== false);
  const wk = await import("../mastery.js").then((m) => m.weekProgress({ hidden: state.settings.hiddenCourses || [] })).catch(() => null);
  const progress = wk && (wk.locked || wk.practiced) ? `${wk.locked ? `${plural(wk.locked, "idea")} locked in` : `${plural(wk.practiced, "idea")} practiced`} this week` : null;
  const P = await import("../plan.js");
  const plan = await P.planBlock({ schedule: await todaySchedule() }).catch((e) => h("div", { class: "note" }, e.message));
  return h("div", { class: "card study-now-card" },
    h("button", { class: "study-now-btn", disabled: !any, onclick: () => import("./practice.js").then((m) => m.studyNow()) },
      h("span", { class: "ico-wrap", "aria-hidden": "true" }, icon("play", 20)),
      h("span", { class: "grow" }, h("b", {}, "Study now"),
        h("small", {}, !any ? "Your practice is being curated. It shows up here as it's ready." : due.length ? `About 10 minutes · ${plural(Math.min(15, due.length), "review")} first` : "About 10 minutes · your next round"),
        progress ? h("span", { class: "pill soft-pill" }, progress) : null)),
    plan);
}

// Next up: what's due, with new and moved items marked (instead of a separate "What changed" card).
const MARK = { new: ["New", ""], moved: ["Moved", ""], earlier: ["Earlier", "warn"] };
async function nextUpCard(work) {
  const { changes = [], changesClearedAt = 0 } = await chrome.storage.local.get(["changes", "changesClearedAt"]);
  const recent = new Map();
  for (const c of changes) if (MARK[c.kind] && c.at > Math.max(changesClearedAt, Date.now() - 7 * DAY)) recent.set(`${c.courseId}:${c.key}`, c);
  const next = h("div", { class: "card" }, h("h3", {}, "Next up"));
  const upcoming = work.slice(0, 7);
  if (!upcoming.length) next.append(h("div", { class: "empty" }, h("span", { class: "big" }, icon("check", 28)), "You're all caught up."));
  upcoming.forEach((a) => {
    const d = relDue(a.due_at, a);
    const ch = recent.get(`${a.course_id}:${a.id}`);
    next.append(h("div", { class: "item next-item" },
      h("span", { class: "dot", style: `background:${courseColor(a.course_id)}` }),
      h("div", { class: "main" },
        h("a", { class: "name", href: a.url, target: "_blank" }, a.name),
        h("div", { class: "meta" }, h("span", { class: `pill ${d.tone}`, title: d.title || null }, d.text), " ",
          ch ? h("span", { class: `pill mark ${MARK[ch.kind][1]}`, title: ch.detail }, MARK[ch.kind][0]) : null, ch ? " " : null,
          h("button", { class: "linkish", onclick: () => openCourse(a.course_id) }, a.course), a.points ? ` · ${a.points} pts` : "", " ",
          a.is_quiz ? h("span", { class: "pill quiz" }, "Quiz") : a.kind === "tool" ? h("span", { class: "pill" }, a.kind_label.replace("submitted on ", "")) : null)),
      doneButton(a)));
  });
  if (work.length > 7) next.append(h("div", { class: "muted" }, `+${work.length - 7} more`));
  // Work turned in on Gradescope (Canvas can't see it): synced when the student asks, since reading Gradescope opens
  // a tab in the background for a moment.
  const gsOn = upcoming.some((a) => connOn(state.settings, "gradescope", a.course_id));
  if (gsOn && await chrome.permissions.contains({ origins: ["https://www.gradescope.com/*"] }).catch(() => false)) {
    const { gsLastCheck } = await chrome.storage.local.get("gsLastCheck").catch(() => ({}));
    const at = gsLastCheck?.state === "ok" ? gsLastCheck.at : 0;
    const m = at ? Math.round((Date.now() - at) / 60e3) : null;
    next.append(h("div", { class: "gs-sync" },
      h("span", { class: "muted grow" }, m == null ? "Gradescope not synced yet" : `Gradescope synced ${m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`}`),
      act("Sync Gradescope", async () => {
        const snap = await send("GS_RECHECK", { force: true });
        if (snap?.courses) state.snapshot = snap;
        const r = snap?.gsLastCheck;
        const done = (r?.courses || []).reduce((a, c) => a + (c.turnedIn || 0), 0);
        toast(r?.state === "login" ? "Log in to Gradescope once (it opens in a tab), then sync again." : r?.state === "ok" ? `Gradescope synced: ${plural(done, "turned-in item")} found.` : `Gradescope didn't answer${r?.error ? `: ${r.error}` : "."}`, { ms: 6000, error: r?.state !== "ok" && r?.state !== "login" });
        rerender();
      }, { cls: "btn tiny soft", ico: "refresh", busyLabel: "Syncing…" })));
  }
  return next;
}

// Gradescope found in a course but not allowed yet (or the permission was lost after a reinstall): one tap.
async function gradescopeCard(upcoming) {
  const gsOn = upcoming.some((a) => connOn(state.settings, "gradescope", a.course_id));
  if (!gsOn || await chrome.permissions.contains({ origins: ["https://www.gradescope.com/*"] }).catch(() => true)) return null;
  const names = [...new Set(upcoming.filter((a) => connOn(state.settings, "gradescope", a.course_id)).map((a) => a.course))].join(", ");
  const { gsSubmitted = {} } = await chrome.storage.local.get("gsSubmitted").catch(() => ({}));
  const before = Object.keys(gsSubmitted).length > 0;
  return h("div", { class: "card note-card gs-found" },
    h("b", {}, before ? "Reconnect Gradescope" : "Gradescope found"), h("p", { class: "muted", style: "margin:4px 0 8px" }, before
      ? "Chrome asks again after a reinstall. Allow it once and work you turn in keeps coming off your list."
      : `${names} uses Gradescope. Allow it, and work you turn in there comes off your list by itself.`),
    h("div", { class: "actions" },
      h("button", { class: "btn small", onclick: async () => {
        let ok = false;
        try { ok = await chrome.permissions.request({ origins: ["https://www.gradescope.com/*"] }); } catch { gsInTab(); return; }
        if (ok) { gsAskedAt = Date.now(); refreshAfterConnect("gradescope"); }
      } }, before ? "Reconnect" : "Allow"),
      h("button", { class: "btn small soft", onclick: async () => {
        let st = state.settings; for (const c of visibleSnapshot()?.courses || []) if (connOn(st, "gradescope", c.id)) st = { ...st, conn: connPick(st, "gradescope", c.id, false) };
        await saveSettings({ conn: st.conn }); rerender();
      } }, "Not now")),
    h("button", { class: "linkish gs-tab", onclick: gsInTab }, "Allow not working? Do it in a tab"));
}

// One-time toasts instead of cards: "CampusPilot updated" (once per version) and Monday's recap (once a week).
async function onceToasts() {
  const { justUpdated, recapSeen } = await chrome.storage.local.get(["justUpdated", "recapSeen"]);
  if (justUpdated) {
    await chrome.storage.local.remove("justUpdated");
    toast(`CampusPilot updated to ${justUpdated.to}.`, { ms: 9000, action: { label: "What's new", run: () => chrome.tabs.create({ url: `https://campuspilot.clabianco.fyi/changelog.html#v${justUpdated.to.split(".").slice(0, 2).join(".")}` }) } });
    return;
  }
  const now = new Date(), day = (now.getDay() + 6) % 7;
  if (day > 1) return;
  const thisWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day).getTime();
  if (recapSeen === thisWeek) return;
  await chrome.storage.local.set({ recapSeen: thisWeek });
  const { weekProgress } = await import("../mastery.js");
  const last = await weekProgress({ hidden: state.settings.hiddenCourses || [], start: thisWeek - 7 * DAY, end: thisWeek }).catch(() => null);
  if (last && (last.locked || last.practiced)) toast(`Last week: ${last.locked ? `${plural(last.locked, "idea")} locked in` : `${plural(last.practiced, "idea")} practiced`}. Nice work.`, { ms: 7000 });
}
