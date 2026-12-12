// What the mic tracks tell us about the transcript: who is talking, and where it is quiet.
// env = RMS loudness per 10 ms frame (one Float32Array per mic track).
//
// An imported transcript (.srt / .vtt / text) mostly has a time range per line; the words inside a line get times shared
// out by word length (srt.js). Moving those word times onto the loudness was tried and measured on a full episode
// against exact word times: cuts of whole lines came out clean less often (39% vs 57%), because loudness has no
// reliable gaps between words. So the line times are kept as they are, and the mics are used only for what they
// do well: telling the speakers apart. Exact word times come from the built-in transcription.
import { r3, percentile } from "./util.js";

export const HOP = 0.01;

function subsample(env) {
  const sample = [];
  const step = Math.max(1, Math.floor(env.length / 20000));
  for (let i = 0; i < env.length; i += step) sample.push(env[i]);
  return sample;
}

/** noise floor -> speech threshold for one track */
export function speechThreshold(env) {
  const sample = subsample(env);
  const floor = percentile(sample, 0.15) || 1e-6;
  const loud = percentile(sample, 0.9) || 0.05;
  return Math.max(floor * 3.2, loud * 0.06, 1e-6);
}

/** how loud this track's own speech is (99th percentile): tracks are compared relative to it, never by raw level */
export function speechLevel(env) {
  return percentile(subsample(env), 0.99) || 1e-6;
}

/**
 * Which track is speaking over [a,b] (index), and how sure (ratio loudest / second).
 * refs = each track's own speech level (speechLevel). Comparing raw levels fails when one mic was recorded much
 * quieter: the loud mic's pickup of the quiet person then beats that person's own mic.
 */
export function dominantTrack(envs, a, b, refs = null) {
  if (envs.length === 1) return { k: 0, ratio: 99 };
  const f0 = Math.max(0, Math.floor(a / HOP)), f1 = Math.max(f0 + 1, Math.ceil(b / HOP));
  const m = envs.map((e, k) => {
    let s = 0, n = 0;
    for (let f = f0; f < f1 && f < e.length; f++) { s += e[f] * e[f]; n++; }
    return n ? Math.sqrt(s / n) / (refs ? refs[k] : 1) : 0;
  });
  let k = 0;
  for (let i = 1; i < m.length; i++) if (m[i] > m[k]) k = i;
  const second = Math.max(...m.filter((_, i) => i !== k), 1e-6);
  return { k, ratio: m[k] / second, levels: m };
}

/**
 * Speaker of every line of an imported transcript, from the mics (track index in word.spk, confidence in
 * word.spkConf). Word times are left as they are. words carry .c (their line's index in cues).
 */
export function captionSpeakers(words, cues, envs) {
  if (!envs.length) return { lines: 0 };
  const refs = envs.map(speechLevel);
  const byCue = new Map();
  for (const w of words) (byCue.get(w.c) || byCue.set(w.c, []).get(w.c)).push(w);
  for (const [ci, ws] of byCue) {
    const cue = cues[ci] || { a: ws[0].s, b: ws[ws.length - 1].e };
    const d = dominantTrack(envs, cue.a, cue.b, refs);
    for (const w of ws) { w.spk = d.k; w.spkConf = Math.min(9, r3(d.ratio)); }
  }
  return { lines: byCue.size };
}

/** speaker per word from loudness (for transcripts that already have word timings) */
export function assignSpeakers(words, envs) {
  if (envs.length < 2) { for (const w of words) w.spk = 0; return; }
  const refs = envs.map(speechLevel);
  // decide per short run of words (single words are too noisy)
  for (let i = 0; i < words.length; i += 3) {
    const seg = words.slice(i, i + 3);
    const d = dominantTrack(envs, seg[0].s, seg[seg.length - 1].e, refs);
    for (const w of seg) { w.spk = d.k; w.spkConf = Math.min(9, r3(d.ratio)); }
  }
}

/** silent stretches (every track quiet) longer than minLen -> [[a,b]] */
export function silences(envs, thrs, minLen = 0.7) {
  if (!envs.length) return [];
  const n = Math.max(...envs.map((e) => e.length));
  const out = [];
  let start = -1;
  for (let f = 0; f <= n; f++) {
    const quiet = f < n && envs.every((e, k) => (e[f] || 0) <= thrs[k]);
    if (quiet && start < 0) start = f;
    if (!quiet && start >= 0) {
      if ((f - start) * HOP >= minLen) out.push([r3(start * HOP), r3(f * HOP)]);
      start = -1;
    }
  }
  return out;
}
