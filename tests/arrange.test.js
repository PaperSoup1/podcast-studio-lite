import { assert, assertEquals } from "jsr:@std/assert@1";
import { placeTakes, voiceActivity, cueActivity, placeAt } from "../js/arrange.js";

// a made-up conversation: two people taking turns, 10 ms loudness curves, and the transcript lines
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function conversation(seed, seconds) {
  const r = rng(seed), turns = [];
  let t = 0.6, who = 0;
  while (t < seconds - 1) {
    const len = 1.5 + r() * (r() < 0.3 ? 30 : 9);
    turns.push({ who, a: t, b: Math.min(seconds, t + len) });
    t += len + 0.25 + r() * 0.9;
    if (r() < 0.85) who = 1 - who;
  }
  return turns;
}
// each mic: its own quiet noise, its own person's voice, and (in one room) the others' voices, softer. The words of a
// turn sound the same in every mic that hears them (same syllables), only the noise differs.
function voice(turns, who, seconds, seed, { bleed = 0 } = {}) {
  const r = rng(seed), n = Math.round(seconds * 100), env = new Float32Array(n);
  for (let i = 0; i < n; i++) env[i] = 0.0008 * (0.7 + 0.6 * r());
  turns.forEach((tn, k) => {
    const gain = tn.who === who ? 1 : bleed;
    if (!gain) return;
    const w = rng(1000 + k * 7919);
    let ph = w() * 6.28;
    for (let i = Math.round(tn.a * 100); i < Math.min(n, Math.round(tn.b * 100)); i++) {
      ph += 2 * Math.PI * (3 + w() * 3) / 100;
      const syl = Math.max(0, Math.sin(ph)) ** 1.5;
      if (w() < 0.02) i += Math.round(w() * 15);                 // little pauses inside a turn
      env[i] += gain * 0.06 * (0.25 + syl) * (0.8 + 0.4 * w());
    }
  });
  return env;
}
const slice = (env, a, b) => env.slice(Math.round(a * 100), Math.round(b * 100));

Deno.test("voice activity: on while the person talks, off in the pauses", () => {
  const turns = [{ who: 0, a: 1, b: 6 }, { who: 1, a: 6.5, b: 12 }, { who: 0, a: 12.4, b: 20 }];
  const act = voiceActivity(voice(turns, 0, 22, 1));
  const share = (a, b) => { let s = 0; for (let i = a * 100; i < b * 100; i++) s += act[i]; return s / ((b - a) * 100); };
  assert(share(1.5, 5.5) > 0.8, "talking");
  assert(share(7, 11.5) < 0.1, "listening");
  assertEquals(cueActivity([{ a: 0.5, b: 1 }], 200)[60], 1);
  assertEquals(placeAt(Float32Array.of(1, 2, 3), 0.01, 5), Float32Array.of(0, 1, 2, 3, 0));
});

Deno.test("recorded at home, the recording restarted once: both takes found by the turns, snapped to start and end", () => {
  const S = 1200, turns = conversation(7, S);
  const A = voice(turns, 0, S, 11), B = voice(turns, 1, S, 12);
  const takes = [{ id: "t1", env: slice(A, 0, 512.37), dur: 512.37 }, { id: "t2", env: slice(A, 548.9, S), dur: S - 548.9 }];
  const cues = turns.map((t) => ({ a: t.a, b: t.b }));
  for (const c of [cues, null]) {
    const out = placeTakes({ takes, others: [{ env: B, offset: 0 }], cues: c, end: S });
    assertEquals(out.map((o) => [o.id, o.offset, o.how, o.snap, o.sure]), [["t1", 0, "turns", "start", true], ["t2", 548.9, "turns", "end", true]]);
  }
  // given in the other order, they still go where they belong
  const rev = placeTakes({ takes: [takes[1], takes[0]], others: [{ env: B, offset: 0 }], cues, end: S });
  assertEquals(rev.map((o) => [o.id, o.offset]), [["t2", 548.9], ["t1", 0]]);
});

Deno.test("a take in the middle, with gaps on both sides, is found to within a fraction of a second", () => {
  const S = 1500, turns = conversation(21, S);
  const A = voice(turns, 0, S, 31), B = voice(turns, 1, S, 32);
  const takes = [{ id: "a", env: slice(A, 0, 400), dur: 400 }, { id: "b", env: slice(A, 431.25, 960), dur: 528.75 }, { id: "c", env: slice(A, 1001.5, S), dur: S - 1001.5 }];
  const out = placeTakes({ takes, others: [{ env: B, offset: 0 }], cues: turns, end: S });
  assertEquals(out[0].offset, 0);
  assert(Math.abs(out[1].offset - 431.25) < 0.5 && out[1].sure && out[1].snap === null, `middle take at ${out[1].offset}`);
  assertEquals(out[2].offset, 1001.5);
});

Deno.test("in one room every mic hears everyone: the sound places a take to the hundredth of a second", () => {
  const S = 900, turns = conversation(5, S);
  const A = voice(turns, 0, S, 41, { bleed: 0.25 }), B = voice(turns, 1, S, 42, { bleed: 0.25 });
  const out = placeTakes({ takes: [{ id: "x", env: slice(A, 0, 300), dur: 300 }, { id: "y", env: slice(A, 333.33, S), dur: S - 333.33 }], others: [{ env: B, offset: 0 }], end: S });
  assertEquals(out[1].how === "sound" || out[1].snap === "end", true);
  assert(Math.abs(out[1].offset - 333.33) < 0.02, `at ${out[1].offset}`);
  assertEquals(out[0].offset, 0);
});

Deno.test("a take from another conversation isn't trusted: it simply follows the one before", () => {
  const S = 1200, turns = conversation(7, S), other = conversation(99, S);
  const A = voice(turns, 0, S, 11), B = voice(turns, 1, S, 12), X = voice(other, 0, S, 13);
  const out = placeTakes({ takes: [{ id: "t1", env: slice(A, 0, 500), dur: 500 }, { id: "zz", env: slice(X, 300, 900), dur: 600 }], others: [{ env: B, offset: 0 }], cues: turns, end: S });
  assertEquals(out[1].sure, false);
  assertEquals(out[1].how, "order");
  assertEquals(out[1].offset, 500);
});

Deno.test("nothing to compare with (camera chapters): one after another, in name order", () => {
  const e = new Float32Array(30000).fill(0.01);
  const out = placeTakes({ takes: [{ id: "c1", env: e, dur: 300 }, { id: "c2", env: e, dur: 300 }, { id: "c3", env: e.slice(0, 9000), dur: 90 }] });
  assertEquals(out.map((o) => [o.offset, o.how, o.sure]), [[0, "order", false], [300, "order", false], [600, "order", false]]);
});

Deno.test("everyone's recording restarted: their takes together, against the transcript, keep the real gap", () => {
  const S = 900, turns = conversation(51, S);
  const A = voice(turns, 0, S, 61), B = voice(turns, 1, S, 62);
  // both stopped at 400 s and started again at 402.5 s; the transcript stops a while before the recordings do
  const sum = (x, y) => x.map((v, i) => v + y[i]);
  const takes = [{ id: "1", env: sum(slice(A, 0, 400), slice(B, 0, 400)), dur: 400 }, { id: "2", env: sum(slice(A, 402.5, S), slice(B, 402.5, S)), dur: S - 402.5 }];
  const cues = turns.filter((t) => t.b < S - 6).map((t) => ({ a: t.a, b: t.b }));
  const out = placeTakes({ takes, cues });
  assertEquals(out[0].offset, 0);
  assert(Math.abs(out[1].offset - 402.5) < 0.1 && out[1].sure, `second take at ${out[1].offset} (${out[1].how}, snap ${out[1].snap})`);
});

Deno.test("two takes found overlapping a little are put one right after the other", () => {
  const S = 1200, turns = conversation(7, S);
  const A = voice(turns, 0, S, 11), B = voice(turns, 1, S, 12);
  // the second take starts 0.7 s before the first one ends (the same seconds recorded twice)
  const out = placeTakes({ takes: [{ id: "t1", env: slice(A, 0, 600.7), dur: 600.7 }, { id: "t2", env: slice(A, 600, S), dur: S - 600 }], others: [{ env: B, offset: 0 }], cues: turns, end: S });
  assertEquals(out[0].offset, 0);
  assert(out[1].offset >= 600.7 - 1e-9, `second take at ${out[1].offset}`);
});

Deno.test("a recording of the whole room hears nothing the mics don't; a camera on someone without a mic does", async () => {
  const { uncoveredShare } = await import("../js/arrange.js");
  const S = 600;
  const three = conversation(77, S).map((t, k) => ({ ...t, who: k % 3 === 2 ? 2 : t.who }));
  const A = voice(three, 0, S, 81, { bleed: 0.15 }), B = voice(three, 1, S, 82, { bleed: 0.15 });
  // everyone at once (a camera on the room, or the call's own recording), a little later than the mics
  const room = voice(three, 0, S, 83, { bleed: 1 });
  const r = uncoveredShare({ env: room.slice(0, (S - 1) * 100), offset: 0 }, [{ env: A, offset: 0 }, { env: B, offset: 0 }], S);
  // person 2 has no mic of their own: the room hears them alone
  const twoOnly = three.filter((t) => t.who !== 2);
  const room2 = voice(three, 2, S, 84, { bleed: 1 });
  const A2 = voice(twoOnly, 0, S, 85, { bleed: 0.15 }), B2 = voice(twoOnly, 1, S, 86, { bleed: 0.15 });
  const k = uncoveredShare({ env: room2, offset: 0 }, [{ env: A2, offset: 0 }, { env: B2, offset: 0 }], S);
  assert(r.share < 0.1, `room: ${r.share}`);
  assert(k.share > 0.2, `camera on someone: ${k.share}`);
});
