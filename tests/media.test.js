import { assert, assertEquals, assertAlmostEquals } from "jsr:@std/assert@1";
import { PartsSource, composePeaks, PEAK_BASE, ENV_HOP } from "../js/media.js";

/** a recording in memory: values at sr */
const fake = (sr, values) => ({
  sr, n: values.length, duration: values.length / sr,
  async readSamples(s0, s1) {
    const o = new Float32Array(Math.max(0, s1 - s0));
    for (let i = 0; i < o.length; i++) o[i] = values[s0 + i] ?? 0;
    return o;
  },
  readRaw(s0, s1) { return this.readSamples(s0, s1); },
});

Deno.test("takes: each take's sound at its place, silence between and around", async () => {
  const P = new PartsSource([{ src: fake(100, new Array(50).fill(1)), offset: 0 }, { src: fake(100, new Array(30).fill(2)), offset: 1 }]);
  assertEquals(P.sr, 100);
  assertEquals(P.n, 130);
  const x = await P.readSamples(40, 110);
  assertEquals([x[0], x[9], x[10], x[59], x[60], x[69]], [1, 1, 0, 0, 2, 2]);
  const y = await P.readSamples(-10, 5);
  assert(y.slice(0, 10).every((v) => v === 0));
  assertEquals(y[10], 1);
  const z = await P.readRaw(125, 140);
  assertEquals([z[0], z[4], z[5], z[14]], [2, 2, 0, 0]);
  // a take moved: the recording ends somewhere else
  P.parts[1].offset = 2;
  P.refresh();
  assertEquals(P.n, 230);
  assertEquals((await P.read(2, 2.05))[0], 2);
  assertEquals((await P.read(1, 1.05))[0], 0);
});

Deno.test("takes: a take at another sample rate is resampled into place", async () => {
  const P = new PartsSource([
    { src: fake(100, new Array(100).fill(0).map((_, i) => i / 100)), offset: 0 },
    { src: fake(100, new Array(100).fill(0.5)), offset: 1 },
    { src: fake(50, new Array(50).fill(0).map((_, i) => i / 50)), offset: 2 },
  ]);
  assertEquals(P.sr, 100);                                  // the most common rate
  const x = await P.readSamples(200, 300);
  assertEquals(x.length, 100);
  for (let i = 4; i < 96; i++) assertAlmostEquals(x[i], i / 100, 0.021, `sample ${i}`);
});

Deno.test("a lane of takes draws each take's waveform at its place, with no holes at a lower sample rate", () => {
  const pk = (sr, n, val) => {
    const nb = Math.ceil(n / PEAK_BASE);
    return { sr, n, levels: [{ spp: PEAK_BASE, mn: new Int16Array(nb).fill(-val), mx: new Int16Array(nb).fill(val) }], env: new Float32Array(Math.ceil(n / (sr * ENV_HOP))).fill(val / 32767) };
  };
  const out = composePeaks([{ pk: pk(48000, 48000, 1000), offset: 0 }, { pk: pk(24000, 24000, 2000), offset: 2 }], 48000, 48000 * 3);
  const L = out.levels[0];
  const bin = (t) => Math.floor((t * 48000) / PEAK_BASE);
  assertEquals(L.mx[bin(0.5)], 1000);
  assertEquals(L.mx[bin(1.5)], 0);
  for (let i = bin(2); i < bin(3); i++) assertEquals(L.mx[i], 2000, `bin ${i}`);
  assertAlmostEquals(out.env[50], 1000 / 32767, 1e-6);
  assertEquals(out.env[150], 0);
  assertAlmostEquals(out.env[250], 2000 / 32767, 1e-6);
  assert(out.levels.length >= 1 && out.levels.every((l, k) => !k || l.spp === out.levels[k - 1].spp * 4));
});

Deno.test("side by side: every camera gets a tile inside the frame, none overlap, a short last row is centered", async () => {
  const { tiles } = await import("../js/render.js");
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const T = tiles(n, 1920, 1080);
    assertEquals(T.length, n);
    assert(T.every((t) => t.x >= 0 && t.y >= 0 && t.x + t.w <= 1920.001 && t.y + t.h <= 1080.001), `n=${n} inside`);
    assert(!T.some((a, i) => T.some((b, j) => i < j && a.x < b.x + b.w - 0.01 && b.x < a.x + a.w - 0.01 && a.y < b.y + b.h - 0.01 && b.y < a.y + a.h - 0.01)), `n=${n} overlap`);
  }
  const five = tiles(5, 1920, 1080);
  assertAlmostEquals(five[3].x + five[4].x + five[4].w, 1920, 0.01);            // the 2 of the last row sit in the middle
});
