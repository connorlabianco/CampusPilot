// Math and code in quiz text: ```code blocks``` (or ~~~), `inline code`, $math$, $$display math$$, \( \) and \[ \].
// Math is drawn with KaTeX (bundled in vendor/katex, loaded by the side panel as window.katex).
// Everything else stays plain text (never parsed as HTML), so a question can't inject anything into the page.

// LaTeX commands seen in course material (bare ones, outside $…$, are drawn as math too).
const CMD = "(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|varpi|rho|varrho|sigma|varsigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega|frac|dfrac|tfrac|sqrt|bar|hat|widehat|tilde|widetilde|vec|dot|ddot|overline|underline|cdot|cdots|ldots|dots|times|div|pm|mp|leq|geq|le|ge|neq|ne|approx|sim|simeq|equiv|propto|infty|sum|prod|int|iint|oint|lim|log|ln|exp|sin|cos|tan|max|min|arg|det|Pr|mathbf|mathrm|mathit|mathbb|mathcal|operatorname|text|textbf|binom|choose|partial|nabla|to|rightarrow|Rightarrow|leftarrow|Leftarrow|leftrightarrow|iff|implies|mapsto|in|notin|subset|subseteq|supset|cup|cap|setminus|emptyset|varnothing|forall|exists|neg|land|lor|mid|perp|parallel|angle|circ|degree|left|right|big|Big|langle|rangle|lfloor|rfloor|lceil|rceil|hbar|ell|prime|top|cdotp|overset|underset|stackrel|boxed|quad|qquad)";
const CLEARLY_MATH = new RegExp(String.raw`\\${CMD}(?![a-zA-Z])|[\^_]|\{[^}]*\}`);
const BARE_CMD = new RegExp(String.raw`\\${CMD}(?![a-zA-Z])`);
/**
 * Text with LaTeX written without $…$ (an AI that forgot them): the math parts get their $ back, so they're drawn as
 * math. A math part is a run of words where at least one has a LaTeX command; operators, numbers and single letters
 * between them belong to it ("\sigma^2 = 4", "is \geq \mu"). Ordinary words end it.
 */
export function markMath(text) {
  const t = String(text ?? "");
  if (!BARE_CMD.test(t)) return t;
  const words = t.split(/(\s+)/);
  const mathy = (w) => BARE_CMD.test(w) || /^[\^_]|[\^_]\{?[\w]/.test(w) && /[\\{}^_]/.test(w);
  const joiner = (w) => /^([=<>+\-*/±×÷≤≥≠≈|()[\],.:;!]+|[a-zA-Z]|\d+(\.\d+)?|[a-zA-Z]?[\^_]\{?\w+\}?|[a-zA-Z]\(\w*\)?)$/.test(w);
  const out = [];
  let run = null; // indices into words of the current math run
  const flush = () => {
    if (!run) return;
    // trailing punctuation and joiners stay outside
    let a = run[0], b = run[run.length - 1];
    while (b > a && (words[b].trim() === "" || (!mathy(words[b]) && /^[.,;:!?)]+$/.test(words[b])))) b--;
    const seg = words.slice(a, b + 1).join("");
    const lead = seg.match(/^[(\[]*/)[0];
    let trail = seg.match(/[.,;:!?]+$/)?.[0] || "";
    let core = seg.slice(lead.length, seg.length - trail.length);
    // a closing bracket that belongs to the text around it, not the math: "(\alpha)"
    const count = (x, c) => x.split(c).length - 1;
    while (/[)\]]$/.test(core) && count(core, ")") + count(core, "]") > count(core, "(") + count(core, "[")) { trail = core.slice(-1) + trail; core = core.slice(0, -1); }
    out.push(lead + (core.trim() ? `$${core.trim()}$` : core) + trail, ...words.slice(b + 1, run[run.length - 1] + 1));
    run = null;
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\s+$/.test(w)) { if (run) run.push(i); else out.push(w); continue; }
    if (mathy(w)) { (run ||= []).push(i); continue; }
    if (run && joiner(w)) {
      // a joiner only belongs to the run if math follows it before the next ordinary word
      let k = i + 1; while (k < words.length && (/^\s+$/.test(words[k]) || (joiner(words[k]) && !mathy(words[k])))) k++;
      if (k < words.length && mathy(words[k])) { run.push(i); continue; }
      // or it ends the run as a value ("= 4")
      if (/^(=|<|>|\d+(\.\d+)?|[a-zA-Z])$/.test(w) || /^\d/.test(w)) { run.push(i); continue; }
    }
    flush(); out.push(w);
  }
  flush();
  return out.join("");
}

// Split text into pieces: { t: "text" | "code" | "icode" | "math" | "dmath", v, lang }
export function tokenize(src) {
  // bare LaTeX outside code and $…$ gets its $ first (code is kept as it is)
  const s = String(src ?? "").split(/((?:```|~~~)[\s\S]*?(?:```|~~~)|`[^`\n]+`|\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<!\\)\$(?:\\\$|[^$\n])+?\$)/).map((x, i) => (i % 2 ? x : markMath(x))).join("");
  const out = [];
  const re = /(?:```|~~~)([\w+#.-]*)[ \t]*\n?([\s\S]*?)(?:```|~~~)|`([^`\n]+)`|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$((?:\\\$|[^$\n])+?)\$/g;
  let last = 0, m;
  while ((m = re.exec(s))) {
    // "$5 and $10" is money, not math: inline $…$ must not start or end with a space, and not be followed by a digit,
    // unless what's inside is clearly math (a LaTeX command, ^, _ or braces): "$ \bar{x} $" and "$\frac{1}{2}$3" are math.
    if (m[7] != null && !CLEARLY_MATH.test(m[7]) && (/^\s|\s$/.test(m[7]) || /\d/.test(s[re.lastIndex] || ""))) { re.lastIndex = m.index + 1; continue; }
    if (m.index > last) out.push({ t: "text", v: s.slice(last, m.index) });
    if (m[2] != null) out.push({ t: "code", v: m[2].replace(/\n$/, ""), lang: m[1] || "" });
    else if (m[3] != null) out.push({ t: "icode", v: m[3] });
    else if (m[4] != null || m[5] != null) out.push({ t: "dmath", v: (m[4] ?? m[5]).trim() });
    else out.push({ t: "math", v: (m[6] ?? m[7]).trim() });
    last = re.lastIndex;
  }
  if (last < s.length) out.push({ t: "text", v: s.slice(last) });
  return out;
}

export const hasRich = (s) => tokenize(s).some((p) => p.t !== "text");

// Builds DOM nodes (a <span class="rich">) for the text.
export function rich(src, doc = document) {
  const box = doc.createElement("span");
  box.className = "rich";
  const parts = tokenize(src);
  const block = (p) => p && (p.t === "code" || p.t === "dmath");
  parts.forEach((p, i) => {
    if (p.t === "text") {
      // No stray blank line or space next to a code block or display math (they already sit on their own line).
      let v = p.v;
      if (block(parts[i - 1])) v = v.replace(/^[ \t]*\n?[ \t]*/, "");
      if (block(parts[i + 1])) v = v.replace(/[ \t]*\n?[ \t]*$/, "");
      if (parts[i - 1]?.t === "math") v = v.replace(/^[.,;:!?)\]]+/, ""); // already placed right after the formula
      v.split("\n").forEach((line, i) => { if (i) box.append(doc.createElement("br")); if (line) box.append(doc.createTextNode(line)); });
    } else if (p.t === "code") {
      const pre = doc.createElement("pre"), code = doc.createElement("code");
      pre.className = "code"; if (p.lang) code.dataset.lang = p.lang;
      code.textContent = p.v;
      pre.append(code); box.append(pre);
    } else if (p.t === "icode") {
      const c = doc.createElement("code"); c.textContent = p.v; box.append(c);
    } else {
      const el = doc.createElement(p.t === "dmath" ? "div" : "span");
      el.className = p.t === "dmath" ? "math display" : "math";
      const k = globalThis.katex;
      try {
        if (!k) throw new Error("no katex");
        const opts = { throwOnError: false, strict: "ignore", trust: false, output: "htmlAndMathml" };
        // Display equations are drawn full size but laid out like text, so a long one wraps at its = and + signs
        // to fit a narrow panel or card instead of running off the edge. (Real display mode never breaks a line.)
        if (p.t === "dmath") {
          try { k.render(`\\displaystyle ${p.v}`, el, { ...opts, displayMode: false, throwOnError: true }); }
          catch { k.render(p.v, el, { ...opts, displayMode: true }); }
        } else k.render(p.v, el, { ...opts, displayMode: false });
      } catch { el.textContent = p.t === "dmath" ? `$$${p.v}$$` : `$${p.v}$`; }
      // Punctuation right after a formula stays on its line (no lone "." at the start of the next one): it joins the
      // formula's last piece only, so the rest of a long formula can still wrap.
      const punct = p.t === "math" && parts[i + 1]?.t === "text" ? (parts[i + 1].v.match(/^[.,;:!?)\]]+/) || [""])[0] : "";
      const last = punct ? [...el.querySelectorAll(".katex-html > .base")].pop() : null;
      if (last) { const pc = doc.createElement("span"); pc.className = "math-punct"; pc.textContent = punct; last.append(pc); }
      else if (punct) el.append(doc.createTextNode(punct));
      box.append(el);
    }
  });
  return box;
}

// AIs often write LaTeX inside JSON with single backslashes ("$\frac{a}{b}$"). In JSON, \f \b \n \t \r are real escapes,
// so "\frac" would silently become a form feed + "rac". Before parsing, double any lone backslash inside string values
// that isn't one of JSON's own escapes used on purpose (\" \\ \/ \uXXXX) or a plain \n line break between words.
export function repairLatexJson(text) {
  return String(text).replace(/"(?:[^"\\]|\\.)*"/gs, (str) =>
    str.replace(/\\(\\|"|\/|u[0-9a-fA-F]{4}|[a-zA-Z]+|.)/g, (all, x) => {
      if (x === "\\" || x === '"' || x === "/" || /^u[0-9a-fA-F]{4}$/.test(x)) return all;
      // \n, \t, \r alone (not starting a longer word like \nu, \theta, \rho) are real line breaks/tabs
      if (/^[ntr]$/.test(x)) return all;
      if (/^[a-zA-Z]+$/.test(x)) {
        if (/^[ntr]$/.test(x[0]) && !LATEX_N.test(x)) return all; // "\nNext line" → keep as newline
        return "\\\\" + x;
      }
      return "\\\\" + x; // \{ \, \; \! \$ \( and friends
    }));
}
// LaTeX commands that start with n, t or r (so "\nu" isn't read as a newline followed by "u").
const LATEX_N = /^(n(u|eq|abla|ot|i|e|eg|exists|ewline|leq|geq|mid|parallel|subseteq|supseteq|rightarrow|leftarrow|cdot|vdash|ormalsize)?|t(heta|au|imes|ext\w*|frac|ilde|o|op|riangle\w*|herefore|extbf|extit|extrm|t|binom|ag|an|anh|h)|r(ho|ightarrow|ight|angle|ceil|floor|m|Rightarrow|ightleftharpoons|ad|oot|e|vert|Vert))$/;
