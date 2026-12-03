// Places: every feature and group of settings by the words a student might type for it ("pomodoro", "dark mode",
// "final grade"). Search (the magnifier) and Settings search both use it, so anything can be found from either.
import { state, go, toast } from "./core.js";

const settings = (find) => () => { state.settingsFind = ""; state.settingsJump = find; go("settings"); };
export const PLACES = [
  { t: "Study schedule", s: "Your class times and study times", k: "schedule calendar classes sections timetable study time week ics my week set study times office hours", run: () => import("./weekai.js").then((m) => m.openWeek()) },
  { t: "Study plan", s: "Home › Study now", k: "plan planner homework replan redo what to study when", run: () => go("today") },
  { t: "Focus timer", s: "The timer button at the top", k: "pomodoro timer focus break session stopwatch", run: () => import("./focus.js").then((m) => m.focusClick()) },
  { t: "What-If calculator", s: "Courses › a course › Grades", k: "grade calculator final exam need what if score weights percent gpa", run: () => { go("courses", { course: null }); toast("Pick a course, then Grades."); } },
  { t: "Learn, Flashcards and Test", s: "Courses › a course › a lecture", k: "quiz me practice questions flashcards test learn mastery checklist study set lecture", run: () => { go("courses", { course: null }); toast("Pick a course, then a lecture."); } },
  { t: "Review", s: "Study now", k: "review due mistakes missed spaced repetition", run: () => go("practice") },
  { t: "Practice exam", s: "Study › Exam prep", k: "course quiz midterm exam test several lectures mixed practice exam", run: () => go("practice") },
  { t: "Export courses", s: "Courses › Export courses", k: "download files zip backup submissions export course", run: () => go("courses", { course: null }) },
  { t: "Hide or reorder courses", s: "Courses › Edit", k: "hide course remove order rename old courses", run: () => { state.coursesEditing = true; go("courses", { course: null }); } },
  { t: "Choose what a course's list shows", s: "Courses › a course › the chips above the list", k: "filter lectures practice exams homework other hide items kinds", run: () => { go("courses", { course: null }); toast("Pick a course. The chips above its list turn each kind on or off."); } },
  { t: "Video speed", s: "Settings › Advanced › Video speed", k: "playback speed faster slower 2x 16x video recordings panopto youtube audio unskippable", run: settings("Video speed control") },
  { t: "Theme and colors", s: "Settings › Appearance", k: "dark mode light theme color appearance glass midnight accent", run: settings("Theme for Canvas") },
  { t: "Text size and accessibility", s: "Settings › Appearance", k: "font bigger larger smaller dyslexia contrast motion accessibility", run: settings("Text size") },
  { t: "Practice and usage", s: "Settings › Account and Usage", k: "gemini ai api key free google turn on practice usage limit reset", run: settings("Usage") },
  { t: "Gradescope", s: "Settings › Connections", k: "gradescope turned in submitted graded", run: settings("Gradescope") },
  { t: "Jupyter notebooks", s: "Settings › Connections", k: "jupyterhub datahub notebook hub", run: settings("Jupyter notebooks") },
  { t: "Google Calendar", s: "Settings › Connections", k: "gcal google calendar events deadlines", run: settings("Google Calendar") },
  { t: "Canvas address and access token", s: "Settings › Connections", k: "canvas url school connect token login", run: settings("Canvas address") },
  { t: "Notifications", s: "Settings › Advanced › Alerts", k: "alerts notifications notify changes grade posted", run: settings("Notify me") },
  { t: "Sign in and sync between computers", s: "Settings › Account", k: "google sign in sync drive account another computer", run: settings("Account") },
  { t: "What CampusPilot adds to Canvas pages", s: "Settings › Advanced", k: "dashboard due soon announcements to do recent grades practice buttons canvas page", run: settings("On Canvas pages") },
  { t: "Your own API key", s: "Settings › Advanced › Your API key", k: "api key openai anthropic claude chatgpt own key", run: settings("Your API key") },
  { t: "Back up or clear my data", s: "Settings › Advanced › Your data", k: "delete erase reset clear privacy backup import restore", run: settings("Clear data") },
  { t: "Your plan on the Canvas calendar", s: "On Canvas: Calendar › the Your plan button", k: "canvas calendar plan overlay month week", run: () => toast("Open the Calendar in Canvas. Your plan is drawn on it, and the Your plan button in the corner lists the next 7 days.", { ms: 9000 }) },
  { t: "Report a problem or send an idea", s: "Settings › Help & feedback", k: "report bug problem broken issue feedback idea suggestion contact support help", run: () => import("./report.js").then((m) => m.openReport()) },
  { t: "Priority and Additional lectures", s: "Courses › a course › Lectures", k: "priority additional extra optional core supplementary sort lectures", run: () => { go("courses", { course: null }); toast("Pick a course: its Lectures list has Priority and Additional buttons at the top."); } },
  { t: "What CampusPilot does", s: "Every feature, one tap away", k: "features what can it do overview help", run: () => import("./features.js").then((m) => m.openFeatures()) },
  { t: "Show the tour", s: "A quick walk through CampusPilot", k: "tour tutorial help guide intro how to", run: () => import("./tour.js").then((m) => m.startTour()) },
];

/** Places whose name or keywords have every word typed (matching from the start of a word). */
export function matchPlaces(q) {
  const words = String(q || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return [];
  return PLACES.map((p) => {
    const name = p.t.toLowerCase().split(/[^a-z0-9]+/), all = `${p.t} ${p.k} ${p.s}`.toLowerCase().split(/[^a-z0-9]+/);
    if (!words.every((w) => all.some((x) => x.startsWith(w)))) return null;
    return { p, score: words.filter((w) => name.some((x) => x.startsWith(w))).length };
  }).filter(Boolean).sort((a, b) => b.score - a.score).map((x) => x.p);
}
