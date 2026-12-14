import { assert, assertEquals } from "jsr:@std/assert@1";
import { mp3Header, indexMp3, mp3Plan, mp3Lag, Mp3Source } from "../js/media.js";

// ---------------------------------------------------------------- made-up MP3 files, byte for byte

const MPEG1_128K = [0xff, 0xfb, 0x90, 0x64];      // MPEG-1 layer III, 128 kbps, 44.1 kHz, joint stereo: 417 bytes
const MPEG1_128K_PAD = [0xff, 0xfb, 0x92, 0x64];  // the same with the padding bit: 418 bytes
const MPEG2_32K_MONO = [0xff, 0xf3, 0x40, 0xc0];  // MPEG-2 layer III, 32 kbps, 22.05 kHz, mono: 104 bytes
const MPEG1_48K = [0xff, 0xfb, 0x94, 0x64];       // MPEG-1 layer III, 128 kbps, 48 kHz: 384 bytes

/** a frame whose payload says which frame it is (no 0xFF byte in it, so nothing looks like a header) */
function frame(h, id) {
  const size = mp3Header(new Uint8Array(h), 0).size;
  const f = new Uint8Array(size).fill(0x55);
  f.set(h);
  f.set([0x7e, Math.floor(id / 40000) % 200, Math.floor(id / 200) % 200, id % 200], 40);
  return f;
}
const idOf = (f, o) => (f[o + 40] === 0x7e ? f[o + 41] * 40000 + f[o + 42] * 200 + f[o + 43] : -1);

/** the "Info" frame LAME and ffmpeg write first: frame count, then encoder delay and padding in the LAME tag */
function infoFrame(h, frames, delay, pad) {
  const f = new Uint8Array(mp3Header(new Uint8Array(h), 0).size);
  f.set(h);
  let p = 4 + 32;
  f.set([0x49, 0x6e, 0x66, 0x6f], p);                                // "Info"
  f.set([0, 0, 0, 0x0f], p + 4);                                     // frames, bytes, TOC, quality
  f.set([(frames >>> 24) & 255, (frames >>> 16) & 255, (frames >>> 8) & 255, frames & 255], p + 8);
  p += 8 + 4 + 4 + 100 + 4;
  f.set(new TextEncoder().encode("LAME3.100"), p);
  const v = (delay << 12) | pad;
  f.set([(v >> 16) & 255, (v >> 8) & 255, v & 255], p + 21);
  return f;
}

function id3v2(bodyLen) {
  const t = new Uint8Array(10 + bodyLen);
  t.set([0x49, 0x44, 0x33, 4, 0, 0, (bodyLen >> 21) & 127, (bodyLen >> 14) & 127, (bodyLen >> 7) & 127, bodyLen & 127]);
  t.set(MPEG1_128K, 50);                                             // a picture's bytes can look like a frame header
  return t;
}
const id3v1 = () => { const t = new Uint8Array(128); t.set([0x54, 0x41, 0x47]); return t; };   // "TAG..."

const blob = (parts) => new Blob(parts);
const frames = (h, n, from = 0) => Array.from({ length: n }, (_, i) => frame(typeof h === "function" ? h(i) : h, from + i));

// ---------------------------------------------------------------- the frame index

Deno.test("mp3 header: sizes, rates and samples per frame", () => {
  const a = mp3Header(new Uint8Array(MPEG1_128K), 0);
  assertEquals([a.sr, a.spf, a.size, a.v1, a.mono], [44100, 1152, 417, true, false]);
  assertEquals(mp3Header(new Uint8Array(MPEG1_128K_PAD), 0).size, 418);
  const b = mp3Header(new Uint8Array(MPEG2_32K_MONO), 0);
  assertEquals([b.sr, b.spf, b.size, b.v1, b.mono], [22050, 576, 104, false, true]);
  assertEquals(mp3Header(new Uint8Array(MPEG1_48K), 0).size, 384);
  assertEquals(mp3Header(new Uint8Array([0xff, 0xfb, 0x00, 0x64]), 0), null);    // free-format bit rate
  assertEquals(mp3Header(new Uint8Array([0xff, 0xfd, 0x90, 0x64]), 0), null);    // layer II
  assertEquals(mp3Header(new Uint8Array([0xff, 0xeb, 0x90, 0x64]), 0), null);    // reserved version
  assertEquals(mp3Header(new Uint8Array([0xff, 0xfb, 0x9c, 0x64]), 0), null);    // reserved sample rate
});

Deno.test("mp3 index: tags in front and behind, the encoder's Info frame, gapless length", async () => {
  const N = 300;
  const f = blob([id3v2(300), infoFrame(MPEG1_128K, N, 576, 1152), ...frames(MPEG1_128K, N), id3v1()]);
  const ix = await indexMp3(f);
  assertEquals([ix.count, ix.sr, ix.spf, ix.junk], [N, 44100, 1152, 0]);
  assertEquals(ix.offs[0], 310 + 417);                               // after the tag and the Info frame
  assertEquals(ix.offs[N - 1], 310 + 417 + (N - 1) * 417);
  assert(ix.gapless);
  assertEquals(ix.delay, 576 + 529);
  assertEquals(ix.n, N * 1152 - 576 - 1152);                         // what the encoder was given
});

Deno.test("mp3 index: no Info frame -> the decoder's samples as they come, nothing taken off", async () => {
  const ix = await indexMp3(blob(frames((i) => (i % 3 ? MPEG1_128K : MPEG1_128K_PAD), 100)));
  assertEquals([ix.count, ix.delay, ix.n, ix.gapless], [100, 0, 100 * 1152, false]);
  let at = 0;
  for (let k = 0; k < 100; k++) { assertEquals(ix.offs[k], at); at += ix.sizes[k]; }
  assertEquals(at, 100 * 417 + 34);                                  // every third frame is one byte longer
});

Deno.test("mp3 index: damage in the middle is stepped over, the frames after it are all found", async () => {
  const junk = new Uint8Array(1000);
  junk.set(MPEG1_128K, 300);                                         // a lone header-like thing in the damage
  const f = blob([infoFrame(MPEG1_128K, 200, 576, 1152), ...frames(MPEG1_128K, 100), junk, ...frames(MPEG1_128K, 100, 100)]);
  const ix = await indexMp3(f);
  assertEquals([ix.count, ix.junk], [200, 1000]);
  assertEquals(ix.offs[100], 417 + 100 * 417 + 1000);
  assertEquals(ix.n, 200 * 1152 - 576 - 1152);                       // the tag's frame count still matches
});

Deno.test("mp3 index: a file cut short keeps its start trim, not the end padding; a torn last frame is left out", async () => {
  const whole = [infoFrame(MPEG1_128K, 500, 576, 1152), ...frames(MPEG1_128K, 120)];
  const torn = frame(MPEG1_128K, 120).subarray(0, 200);
  const ix = await indexMp3(blob([...whole, torn]));
  assertEquals(ix.count, 120);
  assertEquals(ix.n, 120 * 1152 - 576 - 529);
});

Deno.test("mp3 index: MPEG-2 (576 samples a frame), and things that aren't plain MP3", async () => {
  const ix = await indexMp3(blob(frames(MPEG2_32K_MONO, 400)));
  assertEquals([ix.count, ix.sr, ix.spf, ix.v1, ix.mono], [400, 22050, 576, false, true]);
  assertEquals(await indexMp3(blob([new Uint8Array(5000).fill(7)])), null);
  const wav = new Uint8Array(4096); wav.set(new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt "));
  assertEquals(await indexMp3(blob([wav])), null);
  // another sample rate joined on after some damage: the browser decodes that kind of file whole
  assertEquals(await indexMp3(blob([...frames(MPEG1_128K, 50), new Uint8Array(100), ...frames(MPEG1_48K, 50)])), null);
});

// ---------------------------------------------------------------- which frames to decode

Deno.test("mp3 plan: covers the samples asked for (and a frame more), with enough warm-up for the bit reservoir", async () => {
  for (const [h, spf, size] of [[MPEG1_128K, 1152, 417], [MPEG2_32K_MONO, 576, 104]]) {
    const ix = await indexMp3(blob(frames(h, 3000)));
    for (const [s0, s1] of [[0, 1000], [44100, 88200], [123457, 123458], [ix.n - 5000, ix.n]]) {
      const { a, k0, b } = mp3Plan(ix, s0, s1);
      assert(k0 * spf - ix.delay <= s0 && (b + 1) * spf - ix.delay >= s1, `covers ${s0}-${s1}`);
      assert(b === ix.count - 1 || (b + 1) * spf - ix.delay >= s1 + spf, "one frame more at the end");
      if (k0 > 12) {
        // two whole frames, then at least the reservoir's worth of data in front of them, and ~2400 samples
        const bytes = (k0 - 2 - a) * (size - (spf === 1152 ? 38 : 23));
        assert(bytes >= (spf === 1152 ? 511 : 255), `reservoir ${bytes}`);
        assert((k0 - a) * spf >= 2400);
        assert(k0 - a <= 8, `not more warm-up than needed: ${k0 - a}`);
      } else assert(a >= 0);
    }
  }
});

Deno.test("mp3 lag: finds the shift where two readings agree, 0 when there's no sound to go by, null when none fits", () => {
  const sig = new Float32Array(30000).map((_, i) => Math.sin(i * 0.013) * Math.sin(i * 0.0007) * 0.5 + Math.sin(i * 0.31) * 0.1);
  const shifted = (L) => sig.map((_, i) => sig[i - L] ?? 0);         // mine[i + L] == ref[i]
  for (const L of [0, 529, -1105, 1152, -2304]) assertEquals(mp3Lag(sig, shifted(L)), L);
  assertEquals(mp3Lag(new Float32Array(30000), new Float32Array(30000)), 0);
  assertEquals(mp3Lag(sig, sig.map((v) => -v)), null);
});

// ---------------------------------------------------------------- pieces decoded apart line up (with a stand-in decoder)

/**
 * A stand-in for a browser's decoder. Every frame comes out as spf samples counting up (decoder sample d reads d / spf).
 * A whole file (tags + Info frame in front): the Info frame has no sound, and a gapless browser takes the encoder's
 * delay (+529) off. A piece: `trim` samples are left off the start. `endPad` samples of -1 after the end. `drop` more
 * off the start of everything.
 */
function fakeBrowser({ gapless = true, trim = 0, endPad = 0, drop = 0 } = {}) {
  globalThis.OfflineAudioContext = class {
    constructor(ch, len, sr) { this.sr = sr; }
    decodeAudioData(ab) {
      const b = new Uint8Array(ab), vals = [];
      let o = 0, skip = trim;
      if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) o = 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]);
      const h0 = mp3Header(b, o);
      if (h0 && String.fromCharCode(...b.subarray(o + 36, o + 40)) === "Info") {
        const p = o + 36 + 8 + 4 + 4 + 100 + 4, v = (b[p + 21] << 16) | (b[p + 22] << 8) | b[p + 23];
        skip = gapless ? (v >> 12) + 529 : 0;
        o += h0.size;
      }
      while (o + 4 <= b.length) {
        const h = mp3Header(b, o);
        if (!h) throw new Error("not a frame at " + o);
        const id = idOf(b, o);
        for (let i = 0; i < h.spf; i++) vals.push(id + i / h.spf);
        o += h.size;
      }
      for (let i = 0; i < endPad; i++) vals.push(-1);
      const ch = Float32Array.from(vals.slice(skip + drop));
      return Promise.resolve({ length: ch.length, numberOfChannels: 1, sampleRate: this.sr, getChannelData: () => ch });
    }
  };
}

async function openFake(N) {
  const f = blob([id3v2(100), infoFrame(MPEG1_128K, N, 576, 1152), ...frames(MPEG1_128K, N)]);
  Object.defineProperty(f, "name", { value: "test.mp3" });
  return await Mp3Source.open(f);
}

/** every sample read, in pieces that start and end anywhere, is decoder sample t + D (and nothing past the end) */
async function expectReads(s, D) {
  const want = (t) => (t < s.n ? (t + D) / 1152 : 0);
  for (const [s0, s1] of [[0, 3000], [44100 * 3 + 17, 44100 * 4], [100000, 100001], [s.n - 2000, s.n + 50]]) {
    const x = await s.readRaw(s0, s1);
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - want(s0 + i)) > 1e-3) throw new Error(`sample ${s0 + i}: ${x[i]} instead of ${want(s0 + i)}`);
  }
  // the same samples through the 1-second cache, fetched as different pieces
  const a = await s.readSamples(88000, 89500), b = await s.readSamples(88700, 92000);
  for (let i = 700; i < 1500; i++) assertEquals(a[i], b[i - 700]);
  assert(Math.abs(a[0] - want(88000)) < 1e-3);
}

for (const trim of [0, 529, 1105]) {
  Deno.test(`mp3 source (gapless browser, ${trim} left off the start of a piece): every sample from the right place`, async () => {
    fakeBrowser({ trim });
    const s = await openFake(400);
    assert(s, "opened");
    assertEquals([s.kind, s.sr, s.n], ["mp3", 44100, 400 * 1152 - 1728]);
    await expectReads(s, 1105);
  });
}

Deno.test("mp3 source (a browser that keeps the encoder's delay): sample 0 is where that browser has it", async () => {
  fakeBrowser({ gapless: false });
  const s = await openFake(400);
  assertEquals(s.n, 400 * 1152 - 1728 + 1105);
  await expectReads(s, 0);
});

Deno.test("mp3 source (a decoder that pads the end of every piece): lined up by the start, the padding never shows", async () => {
  fakeBrowser({ trim: 1105, endPad: 529 });
  const s = await openFake(400);
  assert(s, "opened");
  await expectReads(s, 1105);
});

Deno.test("mp3 source: a decoder that can't decode a piece, or leaves too much off -> decoded whole instead", async () => {
  globalThis.OfflineAudioContext = class { decodeAudioData() { return Promise.reject(new Error("EncodingError")); } };
  assertEquals(await openFake(400), null);
  fakeBrowser({ drop: 8000 });                     // more than any warm-up
  assertEquals(await openFake(400), null);
  fakeBrowser({ trim: 2304 });                     // more off a piece's start than the encoder's delay: sample 0 is lost
  assertEquals(await openFake(400), null);
});

// ---------------------------------------------------------------- a drive unplugged mid-edit

/** a file whose drive can be unplugged and plugged back in */
function unpluggable(bytes, name) {
  const blob = new Blob([bytes]);
  const f = {
    size: blob.size, name, type: "", gone: false,
    slice(a, b) { const s = blob.slice(a, b); return { arrayBuffer: () => (f.gone ? Promise.reject(new DOMException("The object can not be found here.", "NotFoundError")) : s.arrayBuffer()) }; },
  };
  return f;
}

Deno.test("mp3 source: a file whose drive is unplugged says so in plain words, and isn't silence once it's back", async () => {
  fakeBrowser({});
  const parts = [id3v2(100), infoFrame(MPEG1_128K, 400, 576, 1152), ...frames(MPEG1_128K, 400)];
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((o, p) => (bytes.set(p, o), o + p.length), 0);
  const f = unpluggable(bytes, "guest.mp3");
  const s = await Mp3Source.open(f);
  assert(s, "opened");
  f.gone = true;
  const err = await s.readSamples(200000, 210000).then(() => null, (e) => e);
  assert(err?.fileGone, "a plain 'can't read' error");
  assert(err.message.startsWith("Can't read “guest.mp3” any more"), err.message);
  f.gone = false;                                                    // plugged back in
  const x = await s.readSamples(200000, 210000);
  assert(Math.abs(x[0] - (200000 + 1105) / 1152) < 1e-3, `sound again, not silence: ${x[0]}`);
});
