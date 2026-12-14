// Voice cleanup, the way a podcast engineer treats each mic before the mix:
//   1. a rumble filter (high-pass at 80 Hz: traffic, desk knocks, hum; a voice has nothing useful down there)
//   2. smart mute: each mic is turned down between that person's phrases, so the hiss and the room (and the other
//      people leaking into it, when everyone is in one room) don't add up. It opens a little before the person
//      starts and holds a while after they stop, so no word is clipped; short gaps inside a phrase stay open.
//   3. gentle compression: loud words come down and soft ones come up a little (2:1, soft knee), so a voice stays
//      at an even level without sounding squashed.
// 2 and 3 are worked out once per mic from its 10 ms loudness (a gain per 10 ms) and applied to the sound as it's
// played or exported, exactly the same way in both. Pure functions (unit-tested).
import { highpass, Biquad } from "./loudness.js";
import { HOP } from "./timing.js";

export const VOICE_DEFAULTS = {
  hpHz: 80,
  // smart mute
  openAboveFloor: 12, openBelowSpeech: 30,        // a phrase starts where the sound is this far over the noise floor (dB)
  stayAboveFloor: 6, stayBelowSpeech: 36,         // ...and lasts while it stays this far over it
  bridge: 0.25,                                   // gaps shorter than this inside speech stay open (s)
  pre: 0.15, hold: 0.35,                          // opens this early, closes this late (s)
  // how far down between phrases (dB): more when the hiss is less than hissSnr dB under the speech (a hiss that
  // would sit over -62 dBFS once the voice is at a normal -20: a quiet mic raised a lot is as hissy as a noisy one)
  depthHiss: 20, depthQuiet: 12, hissSnr: 42,
  openMs: 10, closeMs: 150,                       // how fast it opens and closes
  // compression. attackMs/releaseMs are the detector's time constants: 3 and 50 ms are what a compressor set to
  // "attack 12 ms, release 200 ms" in ffmpeg (acompressor) really does, which is what this was tuned against
  ratio: 2, below: 6, knee: 6, attackMs: 3, releaseMs: 50,
};

const dbOf = (rms) => 20 * Math.log10(rms + 1e-6);

function pct(sorted, q) { return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))] : NaN; }

/** the noise floor and the speech level of a mic (dB of its 10 ms loudness), from a sample of its frames */
export function floorAndSpeech(env) {
  const step = Math.max(1, Math.floor(env.length / 60000));
  const live = [];
  for (let f = 0; f < env.length; f += step) { const d = dbOf(env[f]); if (d > -90) live.push(d); }
  live.sort((a, b) => a - b);
  return { floor: pct(live, 0.2), speech: pct(live, 0.9), n: live.length };
}

/**
 * Smart mute for one mic: gain in dB per 10 ms frame (0 = open, -depth = turned down), with the open/close glides
 * already in it. env = the mic's 10 ms loudness (RMS).
 */
export function smartMute(env, o = VOICE_DEFAULTS) {
  const n = env.length, out = new Float32Array(n);
  const { floor, speech, n: live } = floorAndSpeech(env);
  if (!live || !Number.isFinite(floor) || speech - floor < 10) return out;       // no clear speech: leave the mic alone
  const hi = Math.max(floor + o.openAboveFloor, speech - o.openBelowSpeech);
  const lo = Math.max(floor + o.stayAboveFloor, speech - o.stayBelowSpeech);
  const open = new Uint8Array(n);
  // phrases: stretches above `lo` that somewhere reach `hi`
  for (let f = 0; f < n;) {
    if (dbOf(env[f]) <= lo) { f++; continue; }
    let g = f, peak = false;
    while (g < n && dbOf(env[g]) > lo) { if (dbOf(env[g]) > hi) peak = true; g++; }
    if (peak) open.fill(1, f, g);
    f = g;
  }
  // short gaps inside speech stay open
  const bridge = Math.round(o.bridge / HOP);
  for (let f = 0; f < n;) {
    if (open[f]) { f++; continue; }
    let g = f;
    while (g < n && !open[g]) g++;
    if (f > 0 && g < n && g - f < bridge) open.fill(1, f, g);
    f = g;
  }
  // open early, close late
  const pre = Math.round(o.pre / HOP), hold = Math.round(o.hold / HOP);
  const wide = new Uint8Array(n);
  for (let f = 0; f < n;) {
    if (!open[f]) { f++; continue; }
    let g = f;
    while (g < n && open[g]) g++;
    wide.fill(1, Math.max(0, f - pre), Math.min(n, g + hold));
    f = g;
  }
  const depth = speech - floor < o.hissSnr ? o.depthHiss : o.depthQuiet;
  // glides: up `depth` dB in openMs, down in closeMs (per 10 ms frame)
  const up = (depth * HOP * 1000) / o.openMs, down = (depth * HOP * 1000) / o.closeMs;
  let cur = wide[0] ? 0 : -depth;
  for (let f = 0; f < n; f++) {
    const want = wide[f] ? 0 : -depth;
    cur = want > cur ? Math.min(want, cur + up) : Math.max(want, cur - down);
    out[f] = cur;
  }
  return out;
}

/**
 * Gentle compression for one mic: gain in dB per 10 ms frame. The threshold sits `below` dB under the mic's own
 * speech level, and the make-up gain keeps that level where it was (so the voice isn't quieter overall: loud words
 * come down, soft ones up). pre = the smart-mute gains (dB), applied before it as in a real chain.
 */
export function compress(env, speechDb, pre = null, o = VOICE_DEFAULTS) {
  const n = env.length, out = new Float32Array(n);
  if (!Number.isFinite(speechDb)) return out;
  const T = speechDb - o.below, R = o.ratio, W = o.knee;
  const curve = (L) => {
    const over = L - T;
    if (2 * over < -W) return 0;
    if (2 * Math.abs(over) <= W) return ((1 / R - 1) * (over + W / 2) ** 2) / (2 * W);
    return (1 / R - 1) * over;
  };
  const makeup = -curve(speechDb);
  const aA = 1 - Math.exp((-HOP * 1000) / o.attackMs), aR = 1 - Math.exp((-HOP * 1000) / o.releaseMs);
  let p = 10 ** (T / 10);                          // the detector (mean square), starting at the threshold
  for (let f = 0; f < n; f++) {
    const x = env[f] * (pre ? 10 ** (pre[f] / 20) : 1);
    const x2 = x * x;
    p += (x2 - p) * (x2 > p ? aA : aR);
    out[f] = curve(10 * Math.log10(p + 1e-12)) + makeup;
  }
  return out;
}

/**
 * Everything for one mic, as one linear gain per 10 ms frame (null when cleanup is off or there's nothing to do).
 * env = 10 ms loudness on the episode's clock; speechDb = how loud the person's own speech is on it (dB).
 */
export function voiceCurve(env, speechDb, o = VOICE_DEFAULTS) {
  if (!env?.length) return null;
  const gate = smartMute(env, o);
  const sp = Number.isFinite(speechDb) ? speechDb : floorAndSpeech(env).speech;
  const comp = compress(env, sp, gate, o);
  const g = new Float32Array(env.length);
  for (let f = 0; f < g.length; f++) g[f] = 10 ** ((gate[f] + comp[f]) / 20);
  return g;
}

/** multiply samples by a 10 ms gain curve (frame f's gain sits at its middle; linear in between). t0 = time of pcm[0] */
export function applyCurve(pcm, curve, t0, sr) {
  if (!curve?.length) return pcm;
  const last = curve.length - 1;
  const du = 1 / (sr * HOP);
  let u = t0 / HOP - 0.5;
  for (let i = 0; i < pcm.length; i++, u += du) {
    let g;
    if (u <= 0) g = curve[0];
    else if (u >= last) g = curve[last];
    else { const f = Math.floor(u), k = u - f; g = curve[f] + (curve[f + 1] - curve[f]) * k; }
    pcm[i] *= g;
  }
  return pcm;
}

const WARM = 0.05;      // seconds read before a block so the rumble filter has settled when the block starts

/**
 * read samples [s0, s1) of a source with the rumble filter applied (the same result wherever the block starts).
 * read(a, b) -> Promise<Float32Array> at the source's rate sr.
 */
export async function readFiltered(read, s0, s1, sr, hz = VOICE_DEFAULTS.hpHz) {
  const w = Math.round(WARM * sr);
  const x = await read(s0 - w, s1);
  new Biquad(highpass(sr, hz)).run(x);
  return x.subarray(w);
}
