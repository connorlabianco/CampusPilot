// The review sheet: everything worth remembering from one lecture on one page — each idea with its small rules
// (the ones that often decide an answer are marked), then the key terms. Made from the lecture's checklist, which is
// already on this computer; opening it asks no AI anything. Prints cleanly.
import { logError } from "../lib/errlog.js";
window.addEventListener("error", (e) => logError("review", e.error || e.message));
window.addEventListener("unhandledrejection", (e) => logError("review", e.reason));
import { rich } from "../lib/rich.js";
import { itemLevel } from "../lib/checklist.js";

const $ = (s) => document.querySelector(s);
const el = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids.flat().filter((k) => k != null && k !== false)); return n; };
const key = new URLSearchParams(location.search).get("key") || "";
const STAR = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M12 2.6l2.75 5.9 6.45.82-4.74 4.46 1.22 6.4L12 17.06 6.32 20.18l1.22-6.4L2.8 9.32l6.45-.82z"/></svg>';

async function main() {
  const { checklists = {}, itemStats = {}, settings = {} } = await chrome.storage.local.get(["checklists", "itemStats", "settings"]);
  const rec = checklists[key];
  const sheet = $("#sheet");
  if (!rec?.cl) { $("#title").textContent = "Review sheet"; sheet.append(el("p", "rv-empty", "This lecture isn't set up on this computer yet. Open it in CampusPilot's Lectures tab first.")); return; }
  const unit = rec.unit === "cell" ? "cell" : "slide";
  const rule = (settings.masteryLevel || {})[rec.courseId] || "solid";
  const docKey = rec.lecture?.docKey || (/:(F|P|V|J):/.test(key) ? key : "");
  // rules the answer check found wrong aren't shown
  const sections = (rec.cl.sections || []).map((sec) => ({ ...sec, items: sec.items.map((it) => ({ ...it, rules: (it.rules || []).filter((r) => !r.bad) })) })), terms = rec.cl.terms || [];
  const nItems = sections.reduce((a, s) => a + s.items.length, 0), nRules = sections.reduce((a, s) => a + s.items.reduce((b, it) => b + (it.rules?.length || 0), 0), 0);
  document.title = `${rec.lecture?.title || "Lecture"}: review sheet`;
  $("#title").textContent = rec.lecture?.title || "Lecture";
  $("#sub").textContent = ["Review sheet", `${nItems} ideas`, nRules ? `${nRules} rules` : "", terms.length ? `${terms.length} key terms` : ""].filter(Boolean).join(" · ");
  const hasKey = sections.some((s) => s.items.some((it) => it.rules?.some((r) => r.key)));
  $("#crux").closest("label").hidden = !hasKey;
  $("#crux").onchange = (e) => document.body.classList.toggle("crux-only", e.target.checked);
  $("#print").onclick = () => window.print();

  const slideLink = (n) => {
    if (!n) return null;
    if (!docKey) return el("span", "", `${unit[0].toUpperCase()}${unit.slice(1)} ${n}`);
    const a = el("a", "", `${unit[0].toUpperCase()}${unit.slice(1)} ${n}`);
    a.href = chrome.runtime.getURL(`viewer/slide.html?${new URLSearchParams({ key: docKey, page: n })}`); a.target = "_blank"; a.rel = "noopener";
    return a;
  };
  for (const s of sections) {
    const items = el("div", "rv-items");
    for (const it of s.items) {
      const locked = itemLevel(itemStats[key]?.[it.id], rule) === "mastered";
      const lock = locked ? el("span", "rv-lock") : null;
      if (lock) { lock.innerHTML = STAR; lock.append("Locked in"); }
      const rules = (it.rules || []).length ? el("ul", "rv-rules", it.rules.map((r) => el("li", r.key ? "key" : "", r.cue ? el("span", "cue", rich(r.cue)) : null, rich(r.text)))) : null;
      const card = el("div", "rv-item" + (it.rules?.some((r) => r.key) ? " has-key" : ""), el("b", "", rich(it.text)), el("div", "rv-meta", slideLink(it.slides?.[0]), lock), rules);
      items.append(card);
    }
    sheet.append(el("section", "rv-sec", el("h2", "", s.title, el("small", "", `${s.items.length} ${s.items.length === 1 ? "idea" : "ideas"}`)), items));
  }
  if (terms.length) {
    const dl = el("dl", "rv-terms", terms.map((t) => el("div", "", el("dt", "", rich(t.term)), el("dd", "", rich(t.def)))));
    sheet.append(el("section", "rv-sec rv-termsec", el("h2", "", "Key terms", el("small", "", String(terms.length))), dl));
  }
}
main().catch((e) => { logError("review", e); $("#sheet").append(el("p", "rv-empty", "Couldn't open the review sheet. Try again from the lecture's menu.")); });
