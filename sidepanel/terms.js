// CampusPilot's Terms of Use: shown once, before practice is turned on, with one Accept button. Everything that needs
// explaining lives here (and in the privacy policy), so the rest of CampusPilot never has to.
import { h } from "./core.js";
import { icon } from "../lib/icons.js";

export const PRIVACY_URL = "https://campuspilot.clabianco.fyi/privacy.html";

export function termsOfUse({ onAccept, onClose = null }) {
  const sec = (title, ...lines) => h("div", { class: "tou-sec" }, h("b", {}, title), h("ul", {}, lines.map((l) => h("li", {}, l))));
  return h("div", { class: "tou" },
    h("div", { class: "sheet-head" }, h("div", { class: "grow" }, h("b", {}, "Terms of Use"), h("div", { class: "meta" }, "Once, before you start")),
      onClose ? h("button", { class: "x-btn", "aria-label": "Close", onclick: onClose }, icon("close", 16)) : null),
    h("div", { class: "tou-body", tabindex: "0" },
      sec("What CampusPilot does",
        "Reads your own Canvas courses with your existing login, and never submits or changes anything there.",
        "Never opens quizzes, tests or locked items.",
        "Curates practice, flashcards and study plans from your lecture material."),
      sec("How practice is curated",
        "Your lecture material is sent from this browser to Google's Gemini service, using a free key in your own Google account. It doesn't go through CampusPilot.",
        "On Google's free tier, Google may use what's sent to improve its products, and people at Google may review it. Don't add anything private.",
        "Google requires you to be 18 or older to use it, and it has daily limits.",
        "Curated practice can contain mistakes. CampusPilot checks every answer key, but check anything that matters against your course."),
      sec("Your data",
        "Everything stays in this browser. If you sign in to sync, it's also kept in a private CampusPilot folder in your own Google Drive.",
        "No ads, no analytics, no tracking. The developer only gets what you choose to send in a problem report.",
        "You can remove your key, or delete everything, any time in Settings."),
      sec("The fine print",
        "CampusPilot is free and provided as is. It's an independent project, not made by or affiliated with your school, Instructure (Canvas) or Google.",
        h("span", {}, "Full details: ", h("a", { href: PRIVACY_URL, target: "_blank", rel: "noopener" }, "Privacy policy"), "."))),
    h("button", { class: "btn block", onclick: onAccept }, "Accept and continue"));
}
