// deno test --allow-read tests/   Lining up recordings from separate devices (js/sync.js)
import { assert, assertAlmostEquals, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fft, findLag, sumEnvs, syncFeature } from "../js/sync.js";
import { HOP } from "../js/timing.js";

/** small deterministic random numbers */
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** a conversation: who talks when (0 / 1 / -1 nobody), in 10 ms steps, with syllables, words and pauses */
function conversation(seconds, seed) {
  const rnd = rng(seed), n = Math.round(seconds / HOP);
  const who = new Int8Array(n).fill(-1), amp = new Float32Array(n);
  let t = 0, spk = 0;
  while (t < n) {
    const turn = Math.round((3 + rnd() * 9) / HOP), end = Math.min(n, t + turn);
    while (t < end) {
      const syl = Math.round((0.12 + rnd() * 0.4) / HOP), a = 0.5 + rnd();
      for (let k = t; k < Math.min(end, t + syl); k++) { who[k] = spk; amp[k] = a * Math.sin(Math.PI * (k - t) / syl); }
      t += syl + Math.round((rnd() < 0.15 ? 0.4 + rnd() * 1.2 : 0.04 + rnd() * 0.2) / HOP);
    }
    spk = 1 - spk;
    t += Math.round((0.2 + rnd() * 0.8) / HOP);
  }
  return { who, amp, n };
}

/** a mic's loudness curve: how loud it hears each person, a noise floor, and some room echo */
function micEnv(conv, gains, noise, seed, echo = 0) {
  const rnd = rng(seed), out = new Float32Array(conv.n);
  let tail = 0;
  for (let i = 0; i < conv.n; i++) {
    const s = conv.who[i] >= 0 ? conv.amp[i] * gains[conv.who[i]] : 0;
    tail = Math.max(s, tail * echo);
    out[i] = Math.sqrt(tail * tail + noise * noise * (0.5 + rnd()));
  }
  return out;
}

/** what a camera started `late` seconds after the mics (negative: before) heard: its own time starts at 0 */
function shifted(env, late, noise, seed) {
  const rnd = rng(seed), k = Math.round(late / HOP), out = new Float32Array(env.length);
  for (let i = 0; i < out.length; i++) { const j = i + k; out[i] = j >= 0 && j < env.length ? env[j] : noise * (0.5 + rnd()); }
  return out;
}

Deno.test("fft matches a plain DFT, and the inverse brings the signal back", () => {
  const n = 16, re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = Math.sin(i * 0.7) + (i % 3) * 0.25;
  const x = Float64Array.from(re);
  fft(re, im);
  for (let k = 0; k < n; k++) {
    let sr = 0, si = 0;
    for (let t = 0; t < n; t++) { sr += x[t] * Math.cos((2 * Math.PI * k * t) / n); si -= x[t] * Math.sin((2 * Math.PI * k * t) / n); }
    assertAlmostEquals(re[k], sr, 1e-9); assertAlmostEquals(im[k], si, 1e-9);
  }
  fft(re, im, true);
  for (let i = 0; i < n; i++) assertAlmostEquals(re[i], x[i], 1e-12);
});

Deno.test("sync feature ignores how loud a mic is", () => {
  const c = conversation(60, 3);
  const loud = syncFeature(micEnv(c, [0.2, 0.2], 0.001, 1)), quiet = syncFeature(micEnv(c, [0.02, 0.02], 0.0001, 1));
  let d = 0;
  for (let i = 0; i < loud.length; i++) d = Math.max(d, Math.abs(loud[i] - quiet[i]));
  assert(d < 0.05, `differs by ${d}`);
});

Deno.test("a camera started late, early or on time is found to the frame", () => {
  const c = conversation(300, 11);
  const micA = micEnv(c, [0.12, 0.012], 0.0005, 2), micB = micEnv(c, [0.01, 0.09], 0.0004, 3);
  const room = micEnv(c, [0.03, 0.025], 0.002, 4, 0.85);              // a camera's own mic: both people, echo, noise
  const mics = sumEnvs([micA, micB]);
  for (const late of [3.27, -1.53, 0, 41.8]) {
    const r = findLag(mics, shifted(room, late, 0.002, 5));
    assert(r && r.sure, `not sure for ${late}: ${JSON.stringify(r)}`);
    assertAlmostEquals(r.lag, late, 0.02, `found ${r.lag} for ${late}`);
  }
});

Deno.test("two phones (each hears the room) line up with each other", () => {
  const c = conversation(240, 21);
  const phone1 = micEnv(c, [0.05, 0.02], 0.002, 6, 0.8), phone2 = micEnv(c, [0.02, 0.05], 0.003, 7, 0.8);
  const r = findLag(phone1, shifted(phone2, 7.4, 0.003, 8));
  assert(r?.sure, JSON.stringify(r));
  assertAlmostEquals(r.lag, 7.4, 0.02);
});

Deno.test("a different conversation, or silence, is never taken for a match", () => {
  const mics = micEnv(conversation(200, 31), [0.1, 0.1], 0.0005, 9);
  const other = micEnv(conversation(200, 32), [0.1, 0.1], 0.0005, 10);
  const silence = micEnv({ who: new Int8Array(20000).fill(-1), amp: new Float32Array(20000), n: 20000 }, [0, 0], 0.001, 11);
  for (const x of [other, silence]) {
    const r = findLag(mics, x);
    assert(!r || !r.sure, JSON.stringify(r));
  }
});

Deno.test("too little overlap to tell -> null", () => {
  assertEquals(findLag(new Float32Array(100), new Float32Array(100)), null);
});
