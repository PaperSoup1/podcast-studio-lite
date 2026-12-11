// deno test --allow-read tests/   (pure logic only - the browser parts were checked by hand with real files)
import { assert, assertEquals, assertAlmostEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { TimeMap, keepSegments } from "../js/timemap.js";
import { emptyEdit, addCut, restoreRange, setCutEdge, textCutRange, wordCutStates, History, addMute, unmuteRange, setCam, pauseCutRange, wordsInRange } from "../js/edit.js";
import { parseSubtitles, cuesToWords, tokenize, alignToReference, similarity, toSRT } from "../js/srt.js";
import { captionSpeakers, dominantTrack, HOP, silences } from "../js/timing.js";
import { findSuggestions } from "../js/suggest.js";
import { fmtClock, parseClock, fmtTime, normWord, mergeIntervals, splitPunct } from "../js/util.js";

Deno.test("clock formats", () => {
  assertEquals(fmtClock(7.425), "0:00:07.42");          // toFixed rounding like Python's f"{:05.2f}"
  assertEquals(fmtClock(3723.5), "1:02:03.50");
  assertEquals(parseClock("1:02:03.5"), 3723.5);
  assertEquals(parseClock("2:03.25"), 123.25);
  assertEquals(parseClock("75.2"), 75.2);
  assertEquals(fmtTime(65.25, { dec: 2 }), "1:05.25");
  assertEquals(normWord("“Y’all,”"), "y'all");
});

Deno.test("timemap + keep segments", () => {
  const cuts = [{ a: 2, b: 3 }, { a: 5, b: 5.5 }];
  const segs = keepSegments(cuts, 10);
  assertEquals(segs, [[0, 2], [3, 5], [5.5, 10]]);
  const m = new TimeMap(segs);
  assertEquals(m.total, 8.5);
  assertEquals(m.rawToOut(1), 1);
  assertEquals(m.rawToOut(2.5), null);
  assertEquals(m.rawToOutClamped(2.5), 2);
  assertEquals(m.rawToOut(4), 3);
  assertEquals(m.outToRaw(3), 4);
  assertEquals(m.outToRaw(4.25), 5.75);
  assertEquals(m.joins().map((j) => j.out), [2, 4]);
  const p = m.piecesOut(1, 5);
  assertEquals(p.length, 3);
  assertEquals(p[1], { rawA: 3, rawB: 5, outA: 2 });
  // slivers are dropped
  assertEquals(keepSegments([{ a: 1, b: 2 }, { a: 2.005, b: 3 }], 4), [[0, 1], [3, 4]]);
});

Deno.test("cuts merge, restore splits and trims", () => {
  const e = emptyEdit();
  const c1 = addCut(e, 1, 2, { via: "text" }).cut;
  addCut(e, 4, 5);
  const r = addCut(e, 1.9, 4.2);                         // bridges both
  assertEquals(e.cuts.length, 1);
  assertEquals([e.cuts[0].a, e.cuts[0].b], [1, 5]);
  assertEquals(r.merged.length, 2);
  assert(r.merged.some((c) => c.id === c1.id));
  // restore the middle -> split in two
  const res = restoreRange(e, 2.5, 3);
  assertEquals(res.split.length, 1);
  assertEquals(e.cuts.map((c) => [c.a, c.b]), [[1, 2.5], [3, 5]]);
  // trim the right one from the left
  restoreRange(e, 2.9, 3.5);
  assertEquals(e.cuts.map((c) => [c.a, c.b]), [[1, 2.5], [3.5, 5]]);
  // edge can't cross its neighbour
  const id = e.cuts[1].id;
  const mv = setCutEdge(e, id, "a", 2.0, 10);
  assert(mv.to > 2.5);
  assertEquals(e.cuts[1].n, 1);
});

Deno.test("text cut keeps a natural breath", () => {
  const W = [{ w: "I", s: 0, e: 0.2 }, { w: "think", s: 0.25, e: 0.6 }, { w: "um", s: 1.0, e: 1.3 }, { w: "the", s: 1.42, e: 1.55 }];
  const [a, b] = textCutRange(W, 2, 2);
  assertAlmostEquals(a, 0.75, 1e-9);                    // 0.6 + min(0.4/2, 0.15)
  assertAlmostEquals(b, 1.36, 1e-9);                    // 1.42 - min(0.12/2, 0.15)
  const st = wordCutStates(W, [{ a, b }]);
  assertEquals([...st], [0, 0, 1, 0]);
  assertEquals(wordsInRange(W, a, b), [2]);
  assertEquals(pauseCutRange(W, 1, 0.3), [0.75, 0.85]);
});

Deno.test("mutes + camera overrides", () => {
  const e = emptyEdit();
  addMute(e, "a1", 1, 2); addMute(e, "a2", 1.5, 3); addMute(e, "a1", 1.9, 2.5);
  assertEquals(e.mutes.filter((m) => m.track === "a1").map((m) => [m.a, m.b]), [[1, 2.5]]);
  unmuteRange(e, "a1", 1.2, 1.4);
  assertEquals(e.mutes.filter((m) => m.track === "a1").map((m) => [m.a, m.b]), [[1, 1.2], [1.4, 2.5]]);
  setCam(e, 0, 10, "v1"); setCam(e, 4, 6, "v2"); setCam(e, 6, 8, "v2");
  assertEquals(e.cams.map((c) => [c.a, c.b, c.cam]), [[0, 4, "v1"], [4, 8, "v2"], [8, 10, "v1"]]);
  setCam(e, 3, 9, "default");
  assertEquals(e.cams.map((c) => [c.a, c.b, c.cam]), [[0, 3, "v1"], [9, 10, "v1"]]);
  setCam(e, 3, 9, "auto");
  assertEquals(e.cams.map((c) => [c.a, c.b, c.cam]), [[0, 3, "v1"], [3, 9, "auto"], [9, 10, "v1"]]);
  assertEquals(emptyEdit().camMode, "auto");
});

Deno.test("history undo/redo", () => {
  let st = emptyEdit();
  const H = new History(() => st, (s) => (st = s));
  H.push("cut"); addCut(st, 1, 2);
  H.push("cut 2"); addCut(st, 3, 4);
  assertEquals(st.cuts.length, 2);
  assertEquals(H.undo(), "cut 2");
  assertEquals(st.cuts.length, 1);
  assertEquals(H.redo(), "cut 2");
  assertEquals(st.cuts.length, 2);
});

const SRT = `1
00:00:00,928 --> 00:00:02,529
Sam Rivera.

2
00:00:02,529 --> 00:00:04,329
Wow, what a legend.

3
00:00:04,329 --> 00:00:06,460
And it I'm in the presence of.

10
00:00:29,630 --> 00:00:39,174
She's got a ten thousand square foot beautiful facility um right in the heart of Austin and
a public relations expert.
`;

Deno.test("parse an SRT with speaker names", () => {
  const cues = parseSubtitles("﻿" + SRT.replace(/\n/g, "\r\n"));
  assertEquals(cues.length, 4);
  assertEquals(cues[0].a, 0.928);
  assertEquals(cues[3].text.endsWith("public relations expert."), true);
  const words = cuesToWords(cues);
  assertEquals(words[0].w, "Sam");
  assertEquals(words.length, 2 + 4 + 7 + 21);
  assert(words.every((w, i) => i === 0 || w.s >= words[i - 1].s));
  assertAlmostEquals(words[1].e, 2.529, 1e-6);
  assertEquals(tokenize("so — I mean , yes"), ["so—", "I", "mean,", "yes"]);
  const vtt = parseSubtitles("WEBVTT\n\n00:01.000 --> 00:02.500\n<v Ana>Hello there</v>\n");
  assertEquals(vtt[0].spk, "Ana");
  assertEquals(vtt[0].a, 1);
  assert(toSRT([{ a: 1.5, b: 2.25, text: "hi" }]).includes("00:00:01,500 --> 00:00:02,250"));
});

Deno.test("align to reference timings", () => {
  const cues = parseSubtitles(SRT);
  const words = cuesToWords(cues);
  // reference: same words (one misspelt), all 0.13 s later than the cue estimate, plus an extra word
  const ref = words.map((w) => ({ w: w.w === "Rivera." ? "Riviera." : w.w, s: w.s + 0.13, e: w.e + 0.1 }));
  ref.splice(3, 0, { w: "uh", s: 2.6, e: 2.62 });
  const st = alignToReference(words, ref);
  assert(st.ratio > 0.95, `ratio ${st.ratio}`);
  assertAlmostEquals(st.medShift, 0.13, 0.02);
  assert(ref.some((w) => w.w === "Riviera."));
  assert(similarity("rivera", "riviera") >= 0.6);
});

Deno.test("speakers per caption line, even when one mic is much quieter", () => {
  // two mics, 4 s each; mic 0 is loud (host), mic 1 is 30 dB quieter (guest), each picks up the other a little
  const n = 400, host = new Float32Array(n).fill(0.0005), guest = new Float32Array(n).fill(0.00002);
  for (let f = 0; f < 200; f++) { host[f] = 0.2; guest[f] = 0.002; }      // 0-2 s: host talks (guest mic hears bleed)
  for (let f = 200; f < 400; f++) { guest[f] = 0.006; host[f] = 0.01; }   // 2-4 s: guest talks (host mic hears bleed, louder in raw level)
  const cues = [{ a: 0.1, b: 1.9, text: "hello there", i: 0 }, { a: 2.1, b: 3.9, text: "hi back", i: 1 }];
  const words = cuesToWords(cues);
  const before = words.map((w) => [w.s, w.e]);
  const r = captionSpeakers(words, cues, [host, guest]);
  assertEquals(r.lines, 2);
  assertEquals(words.map((w) => w.spk), [0, 0, 1, 1]);
  assertEquals(words.map((w) => [w.s, w.e]), before);                     // word times untouched
  assertEquals(dominantTrack([host, guest], 2.1, 3.9).k, 0);               // raw levels would have picked the host
});

Deno.test("silences", () => {
  const env = new Float32Array(400).fill(0.001);
  for (let f = 100; f < 150; f++) env[f] = 0.2;
  for (let f = 190; f < 260; f++) env[f] = 0.2;
  const sil = silences([env], [0.01], 0.3);
  assertEquals(sil, [[0, 1], [1.5, 1.9], [2.6, 4]]);
  assertEquals(HOP, 0.01);
});

Deno.test("suggestions", () => {
  const txt = "So, um, I think the the thing is, you know, we were like, kind of lost. I was like wow. Like 20 people";
  const toks = tokenize(txt);
  const W = toks.map((w, i) => ({ w, s: i * 0.4, e: i * 0.4 + 0.3, spk: 0 }));
  W[W.length - 3].s += 0; // keep
  const S = findSuggestions(W, "r");
  const reasons = S.map((s) => s.reason);
  assert(reasons.includes("filler"));
  assert(reasons.includes("repeat"));
  assert(reasons.includes("you know"));
  assert(reasons.includes("hedge"));
  assertEquals(reasons.filter((r) => r === "like").length, 1, JSON.stringify(S.filter((s) => s.reason === "like")));
  assert(reasons.includes("lead-in"));
  const rep = S.find((s) => s.reason === "repeat");
  assertEquals(W[rep.i0].w, "the");
  // stable ids
  assertEquals(findSuggestions(W, "r").map((s) => s.sid).join(), S.map((s) => s.sid).join());
});

Deno.test("merge intervals", () => {
  assertEquals(mergeIntervals([[3, 4], [1, 2], [1.5, 2.5], [4, 5]]), [[1, 2.5], [3, 5]]);
});

Deno.test("word punctuation split (spelling fixes keep each copy's own)", () => {
  assertEquals(splitPunct("Rivera."), ["", "Rivera", "."]);
  assertEquals(splitPunct("“Y’all,”"), ["“", "Y’all", ",”"]);
  assertEquals(splitPunct("rock'n'roll"), ["", "rock'n'roll", ""]);
  assertEquals(splitPunct("Sam Rivera?"), ["", "Sam Rivera", "?"]);
  assertEquals(splitPunct("..."), ["...", "", ""]);
});

Deno.test("SRT times never print 60 seconds", () => {
  const srt = toSRT([{ a: 59.9996, b: 61.25, text: "hi" }]);
  assert(srt.includes("00:01:00,000 --> 00:01:01,250"), srt);
});

Deno.test("log events keep their own time and sitting", async () => {
  globalThis.navigator ??= { userAgent: "test" };
  globalThis.screen ??= { width: 1, height: 1 };
  globalThis.innerWidth ??= 1; globalThis.innerHeight ??= 1;
  const { Recorder } = await import("../js/log.js");
  const old = { events: [{ s: 0, t: "uploaded", k: "fix" }], sessions: [{ i: 0 }] };
  const r = new Recorder(old);
  assertEquals(old.events[0].tr, "uploaded");                  // repaired, not lost
  assertEquals(old.events[0].t, null);
  const e = r.add("fix", { t: "uploaded", s: 1.4219, k: "x", to: "Riviera" });
  assertEquals(e.s, 1);                                       // the sitting, not the word's start
  assertEquals(typeof e.t, "number");
  assertEquals(e.tr, "uploaded");
  assertAlmostEquals(e.ws, 1.422, 1e-9);
  assertEquals(e.kind, "x");
  assertEquals(e.k, "fix");
  r.addHeard([[1, 2], [2.1, 3]], [[1, 2.5]]);
  assertEquals(r.listenedMerged(), [[1, 3]]);
  assert(Number.isFinite(r.activeSeconds()));
});

Deno.test("keyboard shortcuts: keys, labels and changing them", async () => {
  const saved = {};
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = String(v); }, removeItem: (k) => { delete saved[k]; } } });
  const { comboOf, comboLabel, Keymap, IS_MAC } = await import("../js/keys.js");
  const mod = IS_MAC ? { metaKey: true } : { ctrlKey: true };
  const ev = (key, o = {}) => ({ key, code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
  assertEquals(comboOf(ev(" ")), "Space");
  assertEquals(comboOf(ev("k")), "K");
  assertEquals(comboOf(ev("z", { ...mod, code: "KeyZ" })), "Mod+Z");
  assertEquals(comboOf(ev("Z", { ...mod, shiftKey: true, code: "KeyZ" })), "Mod+Shift+Z");
  assertEquals(comboOf(ev("?", { shiftKey: true, code: "Slash" })), "?");          // the symbol already says Shift
  assertEquals(comboOf(ev("´", { altKey: true, code: "KeyE" })), "Alt+E");          // ⌥E types ´ on a Mac
  assertEquals(comboOf(ev("Backspace", { shiftKey: true })), "Shift+Backspace");
  assertEquals(comboOf(ev("Shift", { shiftKey: true })), null);
  assertEquals(comboLabel("+"), "+");
  assertEquals(comboLabel("Mod++"), IS_MAC ? "⌘+" : "Ctrl++");
  const km = new Keymap();
  assertEquals(km.action("Space"), "play");
  assertEquals(km.action("Mod+Y"), "redo");
  assertEquals(km.assign("split", "K"), "play");        // K moves from play to split, play keeps Space
  assertEquals(km.keys("play"), ["Space"]);
  assertEquals(new Keymap().action("K"), "split");       // remembered
  assertEquals(new Keymap().action("B"), null);
  km.resetAll();
  assertEquals(new Keymap().action("B"), "split");
  assertEquals(new Keymap().keys("play"), ["Space", "K"]);
});

Deno.test("people's names from file names", async () => {
  const { personFromName } = await import("../js/media.js");
  assertEquals(personFromName("sam_video.mp4"), "sam");
  assertEquals(personFromName("sam_mic.wav"), "sam");
  assertEquals(personFromName("Sam - video.mp4"), "Sam");
  assertEquals(personFromName("SAM-CAM.mp4"), "SAM");
  assertEquals(personFromName("Jo Smith camera 2.mov"), "Jo Smith");
  assertEquals(personFromName("sam_audio_final.wav"), "sam");
  assertEquals(personFromName("app_jo_smith_raw-video-cfr_proxy.mp4"), "jo smith");   // "<app>_<person>_raw-…" names
  assertEquals(personFromName("app_sam_raw-audio_room_123.wav"), "sam");
});
