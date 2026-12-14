import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { kWeighting, highpass, Biquad, LoudnessMeter, gatedLoudness, Limiter, TruePeak, toLufs } from "../js/loudness.js";

const sine = (sr, f, amp, sec, phase = 0) => {
  const n = Math.round(sr * sec), x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * f * i) / sr + phase);
  return x;
};
const db = (x) => 20 * Math.log10(x);

Deno.test("K-weighting at 48 kHz is the filter printed in BS.1770", () => {
  const [s, h] = kWeighting(48000);
  assertAlmostEquals(s.b0, 1.53512485958697, 1e-9);
  assertAlmostEquals(s.b1, -2.69169618940638, 1e-9);
  assertAlmostEquals(s.b2, 1.19839281085285, 1e-9);
  assertAlmostEquals(s.a1, -1.69065929318241, 1e-9);
  assertAlmostEquals(s.a2, 0.73248077421585, 1e-9);
  assertEquals([h.b0, h.b1, h.b2], [1, -2, 1]);
  assertAlmostEquals(h.a1, -1.99004745483398, 1e-9);
  assertAlmostEquals(h.a2, 0.99007225036621, 1e-9);
});

Deno.test("a full-scale 997 Hz tone on one channel reads -3.01 LUFS, at 44.1 and 48 kHz", () => {
  for (const sr of [44100, 48000]) {
    const m = new LoudnessMeter(sr);
    const x = sine(sr, 997, 1, 6);
    for (let i = 0; i < x.length; i += 1000) m.push(x.subarray(i, i + 1000));    // fed in odd-sized blocks
    assertAlmostEquals(m.integrated(), -3.01, 0.05);
  }
});

Deno.test("EBU Tech 3341 case 1: a 1 kHz tone at -23 dBFS on both channels is -23 LUFS", () => {
  const sr = 48000, m = new LoudnessMeter(sr, { channels: 2 });
  m.push(sine(sr, 1000, 10 ** (-23 / 20), 20));
  assertAlmostEquals(m.integrated(), -23, 0.1);
});

Deno.test("the gates: quiet stretches and silence don't pull the reading down", () => {
  const sr = 48000, m = new LoudnessMeter(sr);
  m.push(sine(sr, 1000, 10 ** (-17 / 20), 10));      // about -20 LUFS (mono)
  m.push(sine(sr, 1000, 10 ** (-47 / 20), 10));      // 30 LU quieter: under the relative gate
  m.push(new Float32Array(sr * 10));                  // silence: under the absolute gate
  assertAlmostEquals(m.integrated(), -20.0, 0.15);
  assertEquals(gatedLoudness([]), -Infinity);
  const z = new LoudnessMeter(sr); z.push(new Float32Array(sr * 3));
  assertEquals(z.integrated(), -Infinity);
  assertAlmostEquals(toLufs(1), -0.691, 1e-9);
});

Deno.test("loudness range: a steady tone has none, two levels far apart have a lot", () => {
  const sr = 16000;
  const a = new LoudnessMeter(sr); a.push(sine(sr, 1000, 0.1, 30));
  assert(a.range() < 0.5);
  const b = new LoudnessMeter(sr); b.push(sine(sr, 1000, 0.3, 30)); b.push(sine(sr, 1000, 0.03, 30));
  assertAlmostEquals(b.range(), 20, 1.5);
});

Deno.test("high-pass at 80 Hz: rumble goes, the voice band stays", () => {
  const sr = 48000;
  const level = (f) => {
    const bq = new Biquad(highpass(sr, 80));
    const y = bq.run(sine(sr, f, 1, 2));
    let p = 0; for (let i = sr; i < y.length; i++) p = Math.max(p, Math.abs(y[i]));   // after it settles
    return db(p);
  };
  assert(level(20) < -20, `20 Hz: ${level(20)}`);
  assertAlmostEquals(level(80), -3.01, 0.1);
  assert(Math.abs(level(1000)) < 0.1);
});

Deno.test("limiter: nothing goes over the ceiling, quiet parts pass untouched, timing and length kept", () => {
  const sr = 48000, ceiling = 10 ** (-2 / 20);
  const lim = new Limiter(sr, { ceiling, lookaheadMs: 5, releaseMs: 60 });
  // speech-like: a quiet tone with a few loud bursts
  const x = sine(sr, 220, 0.2, 3);
  for (const at of [0.5, 1.2, 2.0]) for (let i = 0; i < 1500; i++) x[Math.round(at * sr) + i] *= 6;
  const parts = [];
  for (let i = 0; i < x.length; i += 777) parts.push(lim.process(x.subarray(i, i + 777)));
  parts.push(lim.flush());
  const y = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0; for (const p of parts) { y.set(p, o); o += p.length; }
  assertEquals(y.length, x.length + lim.latency);
  let over = 0; for (const v of y) if (Math.abs(v) > ceiling + 1e-6) over++;
  assertEquals(over, 0);
  // far from the bursts the signal comes out exactly as it went in, just later
  const d = lim.latency;
  for (const t of [0.2, 1.0, 1.7, 2.6]) {
    const i = Math.round(t * sr);
    assertAlmostEquals(y[i + d], x[i], 1e-5);
  }
  assertAlmostEquals(lim.minGain, ceiling / 1.2, 0.01);    // the loudest burst (1.2) was brought down to the ceiling
});

Deno.test("limiter: the gain glides down before a peak instead of jumping", () => {
  const sr = 48000, lim = new Limiter(sr, { ceiling: 0.5, lookaheadMs: 5 });
  const x = new Float32Array(2000).fill(0.4);
  x[1000] = 1.0;                                      // one spike, twice the ceiling
  const y = lim.process(x);
  const d = lim.latency;
  assertAlmostEquals(y[1000 + d], 0.5, 1e-6);         // the spike lands exactly on the ceiling
  // the samples before it are turned down step by step (no jump bigger than a few % per sample)
  let maxStep = 0;
  for (let i = 1000 + d - 240; i < 1000 + d; i++) maxStep = Math.max(maxStep, Math.abs(y[i] / 0.4 - y[i - 1] / 0.4));
  assert(maxStep < 0.01, `step ${maxStep}`);
});

Deno.test("true peak sees the peaks between samples", () => {
  const sr = 48000, tp = new TruePeak();
  // a tone at a quarter of the sample rate, shifted so every sample misses the crest: samples at 0.707, crests at 1
  tp.push(sine(sr, sr / 4, 1, 0.1, Math.PI / 4));
  assertAlmostEquals(tp.db, 0, 0.3);
  let sp = 0; for (const v of sine(sr, sr / 4, 1, 0.1, Math.PI / 4)) sp = Math.max(sp, Math.abs(v));
  assertAlmostEquals(db(sp), -3.01, 0.05);
  const t2 = new TruePeak(); t2.push(sine(sr, 1000, 0.5, 0.2));
  assertAlmostEquals(t2.db, db(0.5), 0.05);
});

Deno.test("true-peak limiter: no peak between samples gets over the ceiling either", () => {
  const sr = 48000, ceiling = 10 ** (-1.2 / 20);
  // a bright, spiky signal: a tone at a quarter of the sample rate (crests fall between samples) in loud bursts
  const x = sine(sr, sr / 4 - 37, 1.4, 2, Math.PI / 4);
  for (let i = 0; i < x.length; i++) x[i] *= 0.3 + 0.7 * (Math.sin(i / 3000) > 0.6 ? 1 : 0.2);
  const plain = new Limiter(sr, { ceiling }), tpl = new Limiter(sr, { ceiling, truePeak: true });
  const a = new TruePeak(), b = new TruePeak();
  a.push(plain.process(x)); a.push(plain.flush());
  b.push(tpl.process(x)); b.push(tpl.flush());
  assert(a.db > db(ceiling) + 0.5, `plain limiter lets peaks between samples through: ${a.db}`);
  assert(b.db <= db(ceiling) + 0.1, `true-peak limiter: ${b.db}`);
});
