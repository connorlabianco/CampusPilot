// Small sounds for practice, made in code (no audio files): a soft tick for a right answer that rises in pitch
// through a run of right answers, a three-note chime when a part is finished, a richer one when a lecture is
// locked in. A wrong answer never makes a sound.
// On by default; off with the mute button in the practice window, with Settings › Appearance › Sounds, with Reduce
// motion's neighbor switch, and by itself during the student's own class times (from My week).
import { state, visibleSnapshot } from "./core.js";
import { weekEvents } from "../lib/schedule.js";

let ctx = null;
let muted = false, inClass = false, checkedAt = 0;

/** Read the mute choice and whether a class is on right now (checked again every few minutes). */
export async function soundState({ force = false } = {}) {
  if (force || Date.now() - checkedAt > 3 * 60e3) {
    checkedAt = Date.now();
    const st = await chrome.storage.local.get(["soundMuted", "week"]).catch(() => ({}));
    muted = !!st.soundMuted;
    inClass = classNow(st.week);
  }
  const off = state.settings.sounds === false;
  return { muted, inClass, off, on: !off && !muted && !inClass };
}
function classNow(week) {
  try {
    if (!week?.classes) return false;
    const now = new Date(), day = (now.getDay() + 6) % 7;
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day);
    const hm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const courses = visibleSnapshot()?.courses || [];
    return weekEvents(week, monday, { courses }).some((e) => e.type === "class" && e.day === day && e.meeting?.kind !== "office" && e.start <= hm && hm < e.end);
  } catch { return false; }
}
export async function setMuted(v) {
  muted = !!v;
  await chrome.storage.local.set({ soundMuted: muted }).catch(() => {});
  return soundState();
}
export const soundNow = () => state.settings.sounds !== false && !muted && !inClass;

function audio() {
  if (!ctx) { const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null; ctx = new AC(); }
  if (ctx.state === "suspended") ctx.resume().catch(() => {});
  return ctx;
}
// One soft note: a sine with a touch of its octave, a quick attack and a short fade (warm, like a marimba).
function note(freq, at = 0, dur = 0.16, vol = 0.07) {
  const a = audio(); if (!a) return;
  const t = a.currentTime + at;
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  g.connect(a.destination);
  for (const [mult, share] of [[1, 1], [2, 0.22], [3, 0.06]]) {
    const o = a.createOscillator(), og = a.createGain();
    o.type = "sine"; o.frequency.setValueAtTime(freq * mult, t);
    og.gain.value = share;
    o.connect(og); og.connect(g);
    o.start(t); o.stop(t + dur + 0.02);
  }
}
// A pentatonic ladder (C major pentatonic from C5): every step up sounds good after the last.
const LADDER = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.51, 1567.98, 1760];

/** Right answer. streak: how many in a row, this one included (1 = the first). */
export function tick(streak = 1) { if (soundNow()) note(LADDER[Math.min(LADDER.length - 1, Math.max(0, streak - 1))], 0, 0.15, 0.065); }
/** A part is finished: three rising notes. */
export function partDone() { if (!soundNow()) return; [659.25, 783.99, 1046.5].forEach((f, i) => note(f, i * 0.11, 0.24, 0.06)); }
/** A lecture (or several ideas at once) locked in: a fuller chime. */
export function lockedIn() { if (!soundNow()) return; [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => note(f, i * 0.09, 0.42, 0.05)); note(1318.51, 0.36, 0.5, 0.04); }

/** The first time a sound plays: say so once, and where the mute button is. */
export async function firstSoundHint(toast) {
  const { soundHint } = await chrome.storage.local.get("soundHint").catch(() => ({}));
  if (soundHint) return;
  await chrome.storage.local.set({ soundHint: Date.now() }).catch(() => {});
  toast("Sounds are on for right answers. Mute them with the speaker button up here; they're muted by themselves during your classes.", { ms: 7000 });
}
