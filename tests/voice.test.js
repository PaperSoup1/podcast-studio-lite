import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { smartMute, compress, voiceCurve, applyCurve, readFiltered, floorAndSpeech, VOICE_DEFAULTS } from "../js/voice.js";
import { highpass, Biquad } from "../js/loudness.js";

const HOPS = (s) => Math.round(s / 0.01);
const rms = (db) => 10 ** (db / 20);

/** a 10 ms loudness curve: noise at `floor` dB, speech at `speech` dB in the given [a, b] seconds */
function envOf(sec, floor, speech, parts) {
  const env = new Float32Array(HOPS(sec)).fill(rms(floor));
  for (const [a, b] of parts) for (let f = HOPS(a); f < HOPS(b); f++) env[f] = rms(speech);
  return env;
}

Deno.test("smart mute: open through each phrase (from a little before to a while after), down in between", () => {
  const env = envOf(10, -70, -20, [[1, 2], [2.1, 3], [5, 6]]);
  const g = smartMute(env);
  const at = (t) => g[HOPS(t)];
  assertEquals(floorAndSpeech(env).floor < -69, true);
  // a quiet mic (its hiss 50 dB under the speech) is turned down 12 dB between phrases
  assertEquals(at(0.3), -12);
  assertEquals(at(4.2), -12);
  assertEquals(at(9), -12);
  // open from 150 ms before the phrase (after a 10 ms glide up)...
  assertEquals(at(0.87), 0);
  assertEquals(at(1.5), 0);
  // ...through the 100 ms gap between the two phrases...
  assertEquals(at(2.05), 0);
  // ...and for 350 ms after the end, then a slow glide down (150 ms)
  assertEquals(at(3.3), 0);
  assert(at(3.42) < 0 && at(3.42) > -12, `glide ${at(3.42)}`);
  assertEquals(at(3.6), -12);
});

Deno.test("smart mute: a hissy mic goes down further, a mic with no clear speech is left alone", () => {
  const hissy = smartMute(envOf(10, -50, -15, [[2, 5]]));
  assertEquals(hissy[HOPS(8)], -20);
  // recorded very quietly: the same hiss once the voice is raised to a normal level, so the same depth
  const faint = smartMute(envOf(10, -86, -52, [[2, 5]]));
  assertEquals(faint[HOPS(8)], -20);
  const flat = smartMute(envOf(10, -40, -40, []));
  assertEquals(Math.min(...flat), 0);
  assertEquals(Math.max(...flat), 0);
});

Deno.test("compression: the usual level stays put, loud words come down, soft ones up a little", () => {
  const S = -20;
  const settle = (db) => { const g = compress(new Float32Array(HOPS(3)).fill(rms(db)), S); return g[g.length - 1]; };
  assertAlmostEquals(settle(S), 0, 0.01);
  assertAlmostEquals(settle(S + 10), -5, 0.05);           // 16 dB over the threshold at 2:1 = -8, +3 make-up
  assertAlmostEquals(settle(S - 12), 3, 0.05);            // under the knee: only the make-up
  // loud words come down at once, the gain comes back over a few tenths of a second
  const env = new Float32Array(HOPS(2)).fill(rms(S));
  for (let f = HOPS(1); f < HOPS(1.3); f++) env[f] = rms(S + 12);
  const g = compress(env, S);
  assert(g[HOPS(1.03)] < -3, `attack ${g[HOPS(1.03)]}`);
  assert(g[HOPS(1.32)] < -1.5, `release ${g[HOPS(1.32)]}`);
  assertAlmostEquals(g[HOPS(1.8)], 0, 0.1);
});

Deno.test("voice curve: one linear gain per 10 ms; nothing for an empty mic", () => {
  const env = envOf(6, -70, -22, [[1, 3]]);
  const c = voiceCurve(env, -22);
  assertEquals(c.length, env.length);
  assertAlmostEquals(c[HOPS(2)], 1, 0.02);                 // in a phrase at its usual level: unchanged
  assert(c[HOPS(5)] < 0.4, `between phrases ${c[HOPS(5)]}`);  // -12 dB gate, +3 dB make-up
  assertEquals(voiceCurve(new Float32Array(0), -20), null);
});

Deno.test("a gain curve is applied at the right time, smoothly between frames", () => {
  const curve = new Float32Array([1, 0.5, 0.5]);
  const sr = 1000;
  const x = new Float32Array(30).fill(1);
  applyCurve(x, curve, 0, sr);
  assertAlmostEquals(x[5], 1, 1e-6);          // middle of frame 0
  assertAlmostEquals(x[10], 0.75, 1e-6);      // half way
  assertAlmostEquals(x[15], 0.5, 1e-6);
  assertAlmostEquals(x[29], 0.5, 1e-6);       // past the end: the last value
  const y = new Float32Array(10).fill(1);
  applyCurve(y, curve, 0.01, sr);             // a block that starts later reads the curve from there
  assertAlmostEquals(y[0], 0.75, 1e-6);
});

Deno.test("the rumble filter gives the same sound wherever a block starts", async () => {
  const sr = 48000, n = sr * 2;
  const sig = new Float32Array(n);
  for (let i = 0; i < n; i++) sig[i] = 0.5 * Math.sin((2 * Math.PI * 30 * i) / sr) + 0.3 * Math.sin((2 * Math.PI * 440 * i) / sr) + 0.1 * Math.sin(i * 0.37);
  const whole = new Biquad(highpass(sr, VOICE_DEFAULTS.hpHz)).run(Float32Array.from(sig));
  const read = async (a, b) => { const out = new Float32Array(b - a); for (let i = a; i < b; i++) out[i - a] = i >= 0 && i < n ? sig[i] : 0; return out; };
  let worst = 0;
  for (const s0 of [24000, 50123, 77777]) {
    const blk = await readFiltered(read, s0, s0 + 4800, sr);
    assertEquals(blk.length, 4800);
    for (let i = 0; i < blk.length; i++) worst = Math.max(worst, Math.abs(blk[i] - whole[s0 + i]));
  }
  assert(worst < 2e-3, `difference ${worst}`);
});
