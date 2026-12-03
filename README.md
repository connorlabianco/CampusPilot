<p align="center"><img src="docs/assets/icon.png" width="96" alt=""></p>
<h1 align="center">CampusPilot</h1>
<p align="center">Practice tests, flashcards and a planner for Canvas. Free Chrome extension.</p>
<p align="center">
  <a href="https://chromewebstore.google.com/detail/fimfldjklciihkiipnncdgkbegkkcdim">Chrome Web Store</a> ·
  <a href="https://campuspilot.clabianco.fyi/">Website</a> ·
  <a href="https://campuspilot.clabianco.fyi/privacy.html">Privacy</a> ·
  <a href="https://campuspilot.clabianco.fyi/support.html">Support</a> ·
  <a href="https://campuspilot.clabianco.fyi/changelog.html">What's new</a>
</p>

![CampusPilot](docs/assets/promo-marquee-1400x560.png)

## What it does

Six areas, all in Chrome's side panel next to Canvas:

- **Practice from your lectures:** every lecture is curated in the background into short rounds of practice, flashcards and a review sheet. Answer keys are checked against the lecture (numbers are worked out by CampusPilot itself), every question cites its file and slide, and missed ideas come back on later days.
- **Exam prep:** one card per exam with how ready you are, practice exams shaped like your course's own, exam-style problems with step-by-step help, and one button for weak spots.
- **What's due:** everything due across your courses with new and moved dates marked, an exam countdown, and Gradescope work counted as turned in.
- **Study schedule:** class times found per course in your syllabus, staff pages and Canvas section; the study time you mark; and a plan, sized from the real assignments, placed in it. On Canvas's calendar, as a calendar file, or in Google Calendar.
- **Grades:** what-if calculator with weights from Canvas or your syllabus.
- **Search and connections:** slides by page, recordings by the minute, JupyterHub notebooks as lectures, video speed control, whole-course exports.

Practice is written by Google's Gemini with a free key in the student's own Google account (set up from Google's key page in one click, or by Google sign-in as a fallback); Settings › Advanced takes a key from another service instead. No CampusPilot account and no server: data stays in the browser, plus optional sync (which also backs up lecture files) to a private app folder in the student's own Google Drive. See the [privacy policy](docs/privacy.html).

Before packaging, run `node tools/test-math.mjs` and `node tools/test-questions.mjs` (math rendering and question-check regression tests).

## Install

- **Most people:** install from the [Chrome Web Store](https://chromewebstore.google.com/detail/fimfldjklciihkiipnncdgkbegkkcdim).
- **From source:** download this repository, open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and pick the folder. Google sign-in only works in the store version (see [SETUP-GOOGLE.md](SETUP-GOOGLE.md)).

## Project layout

| Folder | What's in it |
| --- | --- |
| `background.js`, `lib/` | The service worker: Canvas, Gradescope and video readers, mastery, schedule and plan logic, search, sync, focus timer, and the background curator (`lib/curator.js`) |
| `sidepanel/` | The side panel (Home, Courses, Study, Settings) |
| `week/` | Study schedule, the weekly calendar page |
| `content/` | Small scripts on Canvas pages (themes, to-do lists, video speed, the calendar overlay) |
| `viewer/` | The slide viewer the lecture links open |
| `grades/` | The grade calculator |
| `offscreen/` | PDF reading and zip building |
| `vendor/` | Bundled libraries: [pdf.js](https://github.com/mozilla/pdf.js) and [KaTeX](https://github.com/KaTeX/KaTeX), both with their licenses |
| `docs/` | The website, privacy policy, support page and changelog page |
| `worker/`, `wrangler.jsonc` | The website's host on Cloudflare, and the small server that receives "Report a problem" and tool suggestions from the extension |
| `tools/` | `build-changelog.py`, which rebuilds `docs/changelog.html` from `CHANGELOG.md` |

Version history is in [CHANGELOG.md](CHANGELOG.md), also on the website at [What's new](https://campuspilot.clabianco.fyi/changelog.html). After editing it, run `python3 tools/build-changelog.py` to rebuild that page.

CampusPilot is an independent project and isn't affiliated with Instructure, Gradescope, Panopto or any AI provider.
