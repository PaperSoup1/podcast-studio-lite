// Placing takes in time. When one person's recording stopped and started again, their side of the conversation comes
// as several files, and each has to go where it happened. Two ways to find that out:
//  - the sound: in one room every mic hears everyone, so a take's loudness curve matches the other mics (sync.js);
//  - the conversation: when everybody recorded at home, nobody's mic hears the others, but people take turns. A take
//    talks where the others are quiet and where the transcript (if there is one) has words nobody else said.
// A take found within a second or two of where the recording starts or ends, or right after the take before it, is
// put exactly there (recordings start and stop together). Pure functions (unit-tested).
import { HOP } from "./timing.js";
import { findLag, crossSums, prefix, pearson } from "./sync.js";

const SMOOTH = 15;                  // 150 ms
const FILL = 30;                    // gaps under 300 ms inside speech count as speech

/** where a mic's own person is talking (1) or not (0), 10 ms steps: well above the mic's own quiet level */
export function voiceActivity(env) {
  const n = env.length, s = new Float32Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += env[i]; if (i >= SMOOTH) acc -= env[i - SMOOTH]; s[i] = acc / Math.min(i + 1, SMOOTH); }
  const sorted = Float32Array.from(s).sort();
  const floor = sorted[Math.floor(n * 0.1)] + 1e-6, loud = sorted[Math.floor(n * 0.97)] + 1e-6;
  const th = Math.exp(0.65 * Math.log(floor) + 0.35 * Math.log(loud));
  const a = new Float32Array(n);
  let last = -1e9;
  for (let i = 0; i < n; i++) {
    if (s[i] > th) {
      if (i - last > 1 && i - last <= FILL) a.fill(1, last + 1, i);
      a[i] = 1; last = i;
    }
  }
  return a;
}

/** where the transcript has words (1) or not (0), 10 ms steps over n steps */
export function cueActivity(cues, n) {
  const a = new Float32Array(n);
  for (const c of cues || []) {
    const i0 = Math.max(0, Math.floor(c.a / HOP)), i1 = Math.min(n, Math.ceil(c.b / HOP));
    if (i1 > i0) a.fill(1, i0, i1);
  }
  return a;
}

/** x moved by `offset` seconds on a timeline of n steps (zeros where it has nothing) */
export function placeAt(x, offset, n) {
  const out = new Float32Array(n), k = Math.round(offset / HOP);
  for (let i = Math.max(0, k); i < Math.min(n, x.length + k); i++) out[i] = x[i - k];
  return out;
}

/**
 * Correlation (Pearson) of ref[t] with x[t - L] for every shift L from lo to hi (steps), where they overlap by minN
 * steps or more. -> {L, r, z (how far the best stands out), ratio (best / best more than `away` steps from it)} or null
 */
export function scanShifts(ref, x, { lo, hi, minN = 300, away = 300 }) {
  const nR = ref.length, nX = x.length;
  if (nR < 2 || nX < 2) return null;
  const { sums, n } = crossSums(ref, x);
  const PR = prefix(ref), PX = prefix(x);
  const rs = [];
  for (let L = Math.max(lo, -(nX - minN)); L <= Math.min(hi, nR - minN); L++) {
    const { r, n: ov } = pearson(sums[L >= 0 ? L : n + L], PR, PX, L, nR, nX);
    if (ov >= minN) rs.push([L, r]);
  }
  if (rs.length < 3) return null;
  let best = rs[0], mean = 0;
  for (const e of rs) { if (e[1] > best[1]) best = e; mean += e[1]; }
  mean /= rs.length;
  let v = 0;
  for (const e of rs) v += (e[1] - mean) ** 2;
  const sd = Math.sqrt(v / rs.length) || 1e-9;
  let second = 1e-9;
  for (const e of rs) if (Math.abs(e[0] - best[0]) > away && e[1] > second) second = e[1];
  return { L: best[0], r: best[1], z: (best[1] - mean) / sd, ratio: best[1] / second };
}

/**
 * clear enough to act on: the take's talking lines up with the conversation, and nowhere else comes close (ratio: best
 * match / best match more than 30 s away). Measured on real takes: right ones r 0.76-0.84, z 5.5-5.8, ratio 3.2-4.2;
 * a take from another episode r 0.26-0.33, z 2.6-3.0, ratio 1.1-1.2.
 */
export const isSureTurns = ({ r, z, ratio }) => r >= 0.45 && z >= 4 && ratio >= 1.8;

/**
 * Where each take of one person's recording goes.
 *  takes:  [{id, env, dur}]                in the order they were given (file names): the fallback order
 *  others: [{env, offset}]                 everyone else's mics, already in place
 *  cues:   transcript lines [{a, b}] or null
 *  end:    where the conversation ends (s), if known
 * -> [{id, offset, how: "sound"|"turns"|"order", snap: "start"|"end"|"after"|null, sure, r}]
 */
export function placeTakes({ takes, others = [], cues = null, end = 0 }) {
  const ends = [end, ...others.map((o) => o.offset + o.env.length * HOP), cues?.length ? cues[cues.length - 1].b : 0];
  const total = Math.max(...ends, takes.reduce((s, t) => s + t.dur, 0));
  const n = Math.ceil(total / HOP) + 1;
  const out = takes.map((t) => ({ id: t.id, offset: null, how: "order", snap: null, sure: false, r: 0 }));
  if (others.length || cues?.length) {
    // 1. the sound, where the others' mics hear this person too
    let soundRef = null;
    if (others.length) {
      soundRef = new Float32Array(n);
      for (const o of others) { const p = placeAt(o.env, o.offset, n); for (let i = 0; i < n; i++) soundRef[i] += p[i]; }
    }
    // 2. the turns: this person talks where the transcript has words the others didn't say (or, with no transcript,
    //    where the others are quiet)
    const busy = new Float32Array(n);
    for (const o of others) { const p = placeAt(voiceActivity(o.env), o.offset, n); for (let i = 0; i < n; i++) if (p[i] > busy[i]) busy[i] = p[i]; }
    const T = cues?.length ? cueActivity(cues, n) : null;
    const target = new Float32Array(n);
    for (let i = 0; i < n; i++) target[i] = (T ? T[i] : 0) - busy[i];
    const D = 2;                                                       // the scan runs on 20 ms steps, then 10 ms
    const dec = (a) => { const m = Math.floor(a.length / D), o = new Float32Array(m); for (let i = 0; i < m; i++) { let s = 0; for (let k = 0; k < D; k++) s += a[i * D + k]; o[i] = s / D; } return o; };
    const tD = dec(target);
    takes.forEach((t, k) => {
      if (soundRef) {
        const f = findLag(soundRef, t.env, { minOverlap: Math.min(60, t.dur * 0.5) });
        if (f?.sure) { Object.assign(out[k], { offset: f.lag, how: "sound", sure: true, r: f.r }); return; }
      }
      const act = voiceActivity(t.env);
      const lo = Math.round(-30 / (HOP * D)), hi = Math.round((total - t.dur + 30) / (HOP * D));
      const s = scanShifts(tD, dec(act), { lo, hi, minN: Math.round(Math.min(120, t.dur * 0.5) / (HOP * D)), away: Math.round(30 / (HOP * D)) });
      if (!s) return;
      // finer: 10 ms steps around the match
      const f = scanShifts(target, act, { lo: s.L * D - 3 * D, hi: s.L * D + 3 * D, minN: 2, away: 1e9 });
      const off = ((f ? f.L : s.L * D) * HOP);
      if (isSureTurns(s)) Object.assign(out[k], { offset: off, how: "turns", sure: true, r: s.r });
      else Object.assign(out[k], { offset: null, r: s.r, guess: off });
    });
  }
  // 3. recordings start and stop together, and a take can follow the one before it without a gap: a match very close
  //    to one of those moments goes exactly there. (A match is good to a few hundredths of a second, so only a small
  //    step is taken; the end of the transcript is not the end of the recording, so only the recordings' end counts.)
  const SNAP = 0.5;
  const recEnd = Math.max(end, ...others.map((o) => o.offset + o.env.length * HOP));
  const order = out.map((o, k) => ({ o, t: takes[k] })).filter((x) => x.o.offset != null).sort((a, b) => a.o.offset - b.o.offset);
  let prevEnd = null;
  for (const { o, t } of order) {
    const cands = [["start", 0]];
    if (recEnd > 0) cands.push(["end", recEnd - t.dur]);
    if (prevEnd != null) cands.push(["after", prevEnd]);
    let best = null;
    for (const [what, at] of cands) if (Math.abs(o.offset - at) <= SNAP && (!best || Math.abs(o.offset - at) < Math.abs(o.offset - best[1]))) best = [what, at];
    if (best) { o.offset = best[1]; o.snap = best[0]; }
    // two takes can't overlap: a slight overlap is the match's own slack (the take goes right after the other);
    // a real one means the less certain take is out of place
    if (prevEnd != null && o.offset < prevEnd) {
      if (o.offset < prevEnd - 1) { o.how = "order"; o.sure = false; }
      o.offset = prevEnd; o.snap = "after";
    }
    prevEnd = o.offset + t.dur;
  }
  // 4. what's still unknown follows the take before it (in file-name order), the first one at the start
  let last = 0;
  takes.forEach((t, k) => {
    const o = out[k];
    if (o.offset == null) { o.offset = last; o.how = "order"; o.snap = k ? "after" : "start"; o.sure = false; }
    last = Math.max(last, o.offset + t.dur);
    o.offset = Math.round(o.offset * 1000) / 1000;
  });
  return out;
}

/**
 * How much of what a recording hears is nobody else's: the share of the time it hears someone talking while none of
 * the other mics does (each mic's talking widened by 0.3 s, for echo and timing). A camera on the whole room, or the
 * call's own recording of everyone, hears only voices the mics have (near 0); a camera on someone with no mic of their
 * own hears that person alone (well above 0). env/offset as in placeTakes. -> {share, talking (seconds)}
 */
export function uncoveredShare({ env, offset = 0 }, others, total) {
  const n = Math.ceil(total / HOP) + 1;
  const own = placeAt(voiceActivity(env), offset, n);
  const any = new Uint8Array(n);
  for (const o of others) { const p = placeAt(voiceActivity(o.env), o.offset || 0, n); for (let i = 0; i < n; i++) if (p[i]) any[i] = 1; }
  const S = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) S[i + 1] = S[i] + any[i];
  const W = 30;
  let on = 0, alone = 0;
  for (let i = 0; i < n; i++) if (own[i]) { on++; if (S[Math.min(n, i + W + 1)] - S[Math.max(0, i - W)] === 0) alone++; }
  return { share: on ? alone / on : 0, talking: on * HOP };
}
