// What each item in a course's modules is, so the Lectures list can show only what a student studies from:
// lectures, practice exams and reviews, homework, or everything else (syllabus, schedules, forms…).
// A student's own choice for an item (settings.lectureKindOverride[key]) always wins.
export const KINDS = [["lecture", "Lectures"], ["exam", "Practice exams"], ["homework", "Homework"], ["other", "Other"]];
export const DEFAULT_SHOWN = ["priority", "exam"];
// What the Lectures tab's buttons filter by: lectures split into Priority and Additional, then the other kinds.
export const VIEW_KINDS = [["priority", "Priority"], ["additional", "Additional"], ["exam", "Practice exams"], ["homework", "Homework"], ["other", "Other"]];
/** A saved list of shown kinds, from before lectures were split ("lecture" = both). */
export const shownSet = (saved) => new Set((saved || DEFAULT_SHOWN).flatMap((k) => (k === "lecture" ? ["priority", "additional"] : [k])));
const EXAM = /\b(practice|sample|past|old|previous|mock)\b.*\b(exams?|midterms?|finals?|quiz(zes)?|tests?)\b|\b(exams?|midterms?|finals?|tests?)\b.*\b(review|practice|solutions?|answers?|key|prep)\b|\bstudy guide\b|\breview (sheet|session|problems|questions|guide)\b|\b(midterm|final|exam) review\b/i;
const HOMEWORK = /\b(hw|homework|problem sets?|psets?|assignments?|worksheets?|labs?|projects?|solutions?|exercises?)\b/i;
const OTHER = /\b(syllabus|schedule|calendar|polic(y|ies)|welcome|office hours|resources?|rubrics?|forms?|surveys?|sign.?up|logistics|grading|contact|faq|accommodations?)\b/i;
// A whole module can be set too (settings.moduleKindOverride["<course id>:<module name>"]); a single item's choice wins.
export const moduleKey = (l) => `${String(l.key || "").split(":")[0]}:${String(l.module || "").trim()}`;
// aiKinds: what Gemma decided for items the rules below couldn't place (see unsureKind; the student's own choices win).
// An aiKinds entry is a kind ("lecture"…), decided from the title alone (used only when the rules are unsure), or
// { kind, tier, by: "content" }: decided after reading the item's first page, which outranks the title rules.
export const aiKindOf = (v) => (typeof v === "string" ? v : v?.kind || null);
// ---------- Can a study set be made from it? ----------
// What CampusPilot reads well: Canvas pages, PDFs, slide decks (.pptx), documents (.docx), Jupyter notebooks, plain
// written notes (.txt, .md, .tex, .qmd, .rmd) and lecture recordings with captions (the video site). Not study
// material here, whatever the title says: audio and video files (a voice class's .mp3s), pictures, web pages saved as
// .html files, spreadsheets and data, code, zips, sheet music and anything else CampusPilot can't read as text.
const STUDY_EXT = /\.(pdf|pptx|docx|ipynb|txt|md|tex|qmd|rmd)$/i;
const STUDY_MIME = /^(application\/pdf|application\/vnd\.openxmlformats-officedocument\.(presentationml\.presentation|wordprocessingml\.document)|text\/(plain|markdown|x-tex|x-markdown)|application\/(x-ipynb\+json|x-tex))$/i;
const NOT_STUDY_EXT = /\.(mp3|m4a|wav|aac|ogg|oga|flac|aiff?|wma|mp4|mov|m4v|webm|avi|mkv|wmv|png|jpe?g|gif|webp|heic|svg|bmp|tiff?|html?|xhtml|zip|rar|7z|gz|xlsx?|xlsm|numbers|csv|tsv|json|xml|py|r|js|ts|java|c|cpp|h|m|jl|sas|sql|exe|dmg|apk|sib|mus|musx|mscz|mxl|musicxml|mid|midi|ppt|doc|pages|key|odp|odt|ods|rtf|epub|mobi|stl|obj|dwg)$/i;
/** The kind of thing a File item is: "study" (CampusPilot can make a study set from it), "no", or "unknown". */
export function fileFormat(l) {
  const name = String(l.file_name || ""), title = String(l.title || "");
  const mime = String(l.file_type || "").toLowerCase().split(";")[0].trim();
  if (/^(audio|video|image)\//.test(mime) || /^text\/html|^application\/(zip|x-zip|json|xml|octet-stream|vnd\.ms-|vnd\.openxmlformats-officedocument\.spreadsheetml|vnd\.oasis)/.test(mime)) return "no";
  if (STUDY_MIME.test(mime)) return "study";
  if (NOT_STUDY_EXT.test(name) || NOT_STUDY_EXT.test(title)) return "no";
  if (STUDY_EXT.test(name) || STUDY_EXT.test(title)) return "study";
  return mime ? "no" : "unknown";
}
/** True when CampusPilot can turn this item into a study set (a File whose type isn't known yet: not until it is). */
export function studyable(l) {
  if (l.type === "Page" || l.type === "Notebook" || l.type === "Video" || l.type === "HubFile" || l.type === "Upload") return true;
  return l.type === "File" && fileFormat(l) === "study";
}

export function lectureKind(l, overrides = {}, modules = {}, aiKinds = {}) {
  if (overrides[l.key]) return overrides[l.key];
  // A page that's only links to lecture files: the files are listed as lectures themselves; the page isn't studied.
  if (l.link_hub) return "other";
  // Nothing to study in it (an .mp3, a picture, an .html file…): it's "other", whatever its title or section says.
  if (!studyable(l)) return "other";
  if (modules[moduleKey(l)]) return modules[moduleKey(l)];
  const ai = aiKinds[l.key];
  // After a quick read: nothing to study in it → "other"; otherwise its kind, unless the title already says clearly.
  if (ai?.by === "content" && ai.study === false) return "other";
  if (aiKindOf(ai) && unsureKind(l)) return aiKindOf(ai);
  const t = String(l.title || ""), mod = String(l.module || "");
  if (EXAM.test(t)) return "exam";
  // on the hub, the folder says what it is (lectures/, homework/ or labs/, resources/)
  if (l.type === "Notebook" || l.type === "HubFile") return l.nb_kind === "assignment" ? "homework" : "lecture";
  if (l.type === "Upload") return l.nb_kind === "other" ? "other" : l.nb_kind === "homework" ? "homework" : "lecture";
  if (HOMEWORK.test(t)) return "homework";
  if (OTHER.test(t)) return "other";
  if (l.is_lecture) return "lecture";
  if (EXAM.test(mod)) return "exam";
  if (HOMEWORK.test(mod)) return "homework";
  return "other";
}

/** True when only weak hints decide the kind (no clear word in the item's own title): worth asking Gemma. */
export function unsureKind(l) {
  if (!studyable(l)) return false;
  const t = String(l.title || "");
  if (l.type === "Notebook" || l.type === "HubFile" || l.type === "Upload" || EXAM.test(t) || HOMEWORK.test(t) || OTHER.test(t) || /\b(lecture|lec|slides?|lecture notes)\b/i.test(t)) return false;
  return true;
}

// ---------- Priority or Additional (within lectures) ----------
// Priority: the course's core lectures, what exams test. Additional: optional or supplementary material (extra
// readings, bonus slides, enrichment). Titles decide most; Gemma reads the first page of the rest.
export const TIERS = [["priority", "Priority"], ["additional", "Additional"]];
const ADDITIONAL = /\b(optional|supplement(al|ary|s)?|extra|bonus|further|recommended|additional|appendix|errata|enrichment|for fun|going deeper|beyond the|if you('re| are) curious|not (on|for) the exam)\b/i;
const CORE = /\b(lecture|lec|slides?|lecture notes|notes|chapter|ch\.? ?\d+|week ?\d+|wk ?\d+|unit ?\d+|day ?\d+|class ?\d+|session ?\d+|topic ?\d+|part ?\d+|l\d{1,2})\b/i;
/** tierOverride: the student's own choice per item (settings.lectureTierOverride). */
export function lectureTier(l, overrides = {}, aiKinds = {}) {
  if (overrides[l.key]) return overrides[l.key];
  const ai = aiKinds[l.key];
  if (ai?.tier && unsureTier(l)) return ai.tier;
  const t = String(l.title || ""), mod = String(l.module || "");
  if (ADDITIONAL.test(t)) return "additional";
  if ((l.type === "Notebook" || l.type === "HubFile") && l.nb_kind === "additional") return "additional";
  if (CORE.test(t) || l.type === "Notebook" || l.type === "HubFile" || l.type === "Upload" || l.type === "Video") return "priority";
  if (ADDITIONAL.test(mod)) return "additional";
  return l.is_lecture ? "priority" : "additional";
}
/** True when the title alone can't say whether a lecture item is core. */
export function unsureTier(l) {
  const t = String(l.title || "");
  return !(ADDITIONAL.test(t) || CORE.test(t) || l.type === "Notebook" || l.type === "HubFile" || l.type === "Upload" || l.type === "Video");
}
/** Worth reading the first page: Canvas pages (often just a list of links), and items neither rule can place. */
// Pages and files get a quick read of their first page (Gemma, the cheapest model) to make sure there's real study
// material in them: pages are often just links, an embedded video or instructions, and a PDF can be a sign-up
// sheet, lyrics or a score. Notebooks and recordings with captions are lecture material already.
export const needsContentCheck = (l) => studyable(l) && (l.type === "Page" || l.type === "File");
/** Made by itself (no one picked it): only once that quick read found real material in it. */
export const autoReady = (l, aiKinds = {}) => studyable(l) && (!needsContentCheck(l) || (aiKinds[l.key]?.by === "content" && aiKinds[l.key]?.study !== false));

/** The kinds of lecture item CampusPilot can make a study set from. */
export const STUDY_TYPES = ["File", "Page", "Notebook", "HubFile", "Upload"];
