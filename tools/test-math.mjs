// Regression tests run before every package: math in answer choices and question text renders as math (bare LaTeX,
// spaced $…$, escaped dollars stay money), and worked-step questions keep formula choices but drop fixed-value ones.
// Run: node tools/test-math.mjs   (exits non-zero on any failure)
import { tokenize, markMath } from "../lib/rich.js";
import { normalize } from "../lib/qtypes.js";
const cases = [
  ["$\\mu$", "math"], ["\\sigma^2 = 4", "math"], ["$ \\bar{x} $", "math"], ["$\\frac{1}{2}$3", "math,text"],
  ["$P(X \\le 3)$", "math"], ["\\(\\hat{p}\\)", "math"], ["$\\neq$ 0", "math,text"], ["\\$5 and $\\alpha$", "text,math"],
  ["The mean \\bar{x} is \\geq \\mu", "text,math,text,math"], ["It costs $5 and $10 today", "text"],
  ["Use \\frac{a}{b} here.", "text,math,text"], ["Compute \\sqrt{n} times \\sigma", "text,math,text,math"],
  ["C:\\Users\\me\\docs", "text"], ["The variance is \\sigma_1^2/n_1 + \\sigma_2^2/n_2.", "text,math,text"],
  ["```\nx = \\alpha\n```", "code"], ["`\\sigma`", "icode"], ["plain words only", "text"],
  ["$\\sigma^2 = 4$ and \\mu", "math,text,math"], ["(\\alpha)", "text,math,text"], ["Pick \\theta = 0.5, then stop.", "text,math,text"],
];
let bad = 0;
for (const [src, want] of cases) {
  const got = tokenize(src).map((p) => p.t).join(",");
  if (got !== want) { bad++; console.log("FAIL", JSON.stringify(src), "->", got, `(want ${want})`, JSON.stringify(markMath(src))); }
}
const step = (opts) => normalize({ type: "steps", items: ["1.1"], slide: 1, group: "g", level: "apply", question: "n={n} s={s}", recipe: { vars: { n: [16, 25], s: [6, 12] } },
  steps: [{ question: "Pick", options: opts, answer: 0, hint: "x" }, { question: "Compute", formula: "s/sqrt(n)", decimals: 2, hint: "x" }], explanation: "e" });
const choices = [[["$s/\\sqrt{n}$", "$s/n$", "$s^2/n$"], true], [["half as large", "a quarter as large", "the same"], true], [["$x_1 + x_2$", "$2x$", "$\\frac{1}{2}$ of it"], true],
  [["2.45", "3.1", "1.2"], false], [["SE = 2", "SE = 3", "SE = 4"], false], [["$\\approx 1.22$ cm", "2 cm", "3 cm"], false], [["12%", "15%", "20%"], false], [["$-3.5$", "$4$", "$0$"], false]];
for (const [opts, keep] of choices) if (!!step(opts) !== keep) { bad++; console.log("FAIL step choices", JSON.stringify(opts), keep ? "should be kept" : "should be dropped"); }
console.log(bad ? `${bad} failed` : `all ${cases.length + choices.length} passed`);
process.exit(bad ? 1 : 0);
