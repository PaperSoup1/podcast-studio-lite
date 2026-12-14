import { assert, assertEquals } from "jsr:@std/assert@1";
import { parseFlacHeader, flacFrameHeader, FlacSource } from "../js/media.js";

// ---------------------------------------------------------------- made-up FLAC files: uncompressed ("verbatim") frames

const CRC8 = (() => { const t = new Uint8Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 7) & 255 : (c << 1) & 255; t[i] = c; } return t; })();
const crc8 = (b) => b.reduce((c, x) => CRC8[c ^ x], 0);
const cat = (...parts) => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
const be = (v, n) => Uint8Array.from({ length: n }, (_, i) => Math.floor(v / 2 ** (8 * (n - 1 - i))) & 255);

/** a number coded the way FLAC frame headers code it (like UTF-8) */
function utf8num(v) {
  if (v < 0x80) return [v];
  const out = [];
  let n = 1;
  while (v >= 2 ** (5 * n + 6) && n < 6) n++;
  for (let i = 0; i < n; i++) { out.unshift(0x80 | (v & 0x3f)); v = Math.floor(v / 64); }
  out.unshift(((0xff << (7 - n)) & 0xff) | v);
  return out;
}

const SR = 44100, B = 1152;
/** sample value at position s (the same on both channels): something that changes every sample */
const val = (s) => ((s * 7919) % 60000) - 30000;

function frameHeader(f, n, last) {
  const h = [0xff, 0xf8, ((last ? 7 : 3) << 4) | 9, (1 << 4) | (4 << 1), ...utf8num(f)];   // 1152 samples, 44.1 kHz, stereo, 16-bit
  if (last) h.push(((n - 1) >> 8) & 255, (n - 1) & 255);
  h.push(crc8(h));
  return Uint8Array.from(h);
}

function frame(f, n, last, plant = null) {
  const body = new Uint8Array(2 * (1 + 2 * n)), dv = new DataView(body.buffer);
  for (let c = 0, o = 0; c < 2; c++) {
    body[o++] = 0x02;                                                   // verbatim subframe
    for (let i = 0; i < n; i++, o += 2) dv.setInt16(o, val(f * B + i));
  }
  if (plant) body.set(plant, 200);                                      // a header-looking thing inside the sound
  return cat(frameHeader(f, n, last), body, new Uint8Array(2));         // (frame CRC-16 not checked here)
}

function flacFile({ total = 2000 * B - 300, seek = null, id3 = false, plantAt = -1 } = {}) {
  const frames = [];
  for (let f = 0, s = 0; s < total; f++, s += B) {
    const n = Math.min(B, total - s);
    frames.push(frame(f, n, n < B, f === plantAt ? frameHeader(900, B, false) : null));
  }
  const maxFrame = Math.max(...frames.map((x) => x.length));
  const info = cat(be(B, 2), be(B, 2), be(0, 3), be(maxFrame, 3),
    Uint8Array.from([(SR >> 12) & 255, (SR >> 4) & 255, ((SR & 15) << 4) | ((2 - 1) << 1) | ((16 - 1) >> 4), (((16 - 1) & 15) << 4) | (Math.floor(total / 2 ** 32) & 15)]),
    be(total % 2 ** 32, 4), new Uint8Array(16));
  const blocks = [cat(Uint8Array.from([seek ? 0 : 0x80, 0, 0, 34]), info)];
  if (seek) {
    // seek points: every `seek` frames (offsets from the first frame), one placeholder at the end
    const pts = [];
    let off = 0;
    for (let f = 0; f < frames.length; f++) { if (f % seek === 0) pts.push(cat(be(f * B, 8), be(off, 8), be(B, 2))); off += frames[f].length; }
    pts.push(cat(new Uint8Array(8).fill(255), new Uint8Array(10)));
    const body = cat(...pts);
    blocks.push(cat(Uint8Array.from([0x80 | 3, (body.length >> 16) & 255, (body.length >> 8) & 255, body.length & 255]), body));
  }
  const tag = id3 ? cat(Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 1, 0]), new Uint8Array(128)) : new Uint8Array(0);
  return { bytes: cat(tag, Uint8Array.from([0x66, 0x4c, 0x61, 0x43]), ...blocks, ...frames), frames, total };
}

/** a stand-in for the browser's FLAC decoder (reads the verbatim frames above, all its metadata first) */
function fakeDecoder() {
  globalThis.OfflineAudioContext = class {
    constructor(c, l, sr) { this.sr = sr; }
    decodeAudioData(ab) {
      const b = new Uint8Array(ab);
      let o = b[0] === 0x49 ? 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]) : 0;
      if (String.fromCharCode(...b.subarray(o, o + 4)) !== "fLaC") return Promise.reject(new Error("EncodingError"));
      o += 4;
      let total = 0;
      for (;;) {
        const last = b[o] & 0x80, type = b[o] & 0x7f, len = (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
        if (type === 0) total = (b[o + 4 + 13] & 15) * 2 ** 32 + ((b[o + 4 + 14] << 24) | (b[o + 4 + 15] << 16) | (b[o + 4 + 16] << 8) | b[o + 4 + 17]) >>> 0;
        o += 4 + len;
        if (last) break;
      }
      const L = [], R = [];
      while (o < b.length) {
        if (b[o] !== 0xff) return Promise.reject(new Error("not a frame at " + o));
        const bsc = b[o + 2] >> 4;
        let p = o + 4, v = b[p];
        p += 1 + (v < 0x80 ? 0 : v < 0xe0 ? 1 : v < 0xf0 ? 2 : v < 0xf8 ? 3 : 4);
        let n = B;
        if (bsc === 7) { n = ((b[p] << 8) | b[p + 1]) + 1; p += 2; }
        p += 1;
        for (const ch of [L, R]) { p += 1; for (let i = 0; i < n; i++, p += 2) ch.push((((b[p] << 8) | b[p + 1]) << 16 >> 16) / 32768); }
        o = p + 2;
      }
      const l = Float32Array.from(L.slice(0, total || L.length)), r = Float32Array.from(R.slice(0, total || R.length));
      return Promise.resolve({ length: l.length, numberOfChannels: 2, sampleRate: this.sr, getChannelData: (c) => (c ? r : l) });
    }
  };
}

const open = (bytes) => { const f = new Blob([bytes]); Object.defineProperty(f, "name", { value: "t.flac" }); return FlacSource.open(f); };

/** reads anywhere, in any order (the middle first: nothing known there yet), give exactly the samples written */
async function expectReads(s, total) {
  for (const [a, b] of [[total / 2 | 0, (total / 2 | 0) + 3000], [100, 2000], [total - 5000, total + 100], [777777, 777777 + 44100], [0, 1], [B * 1000 - 3, B * 1000 + 3]]) {
    const x = await s.readRaw(a, b);
    for (let i = 0; i < x.length; i++) {
      const t = a + i, want = t < total ? val(t) / 32768 : 0;
      if (Math.abs(x[i] - want) > 1e-9) throw new Error(`sample ${t}: ${x[i]} instead of ${want}`);
    }
  }
}

// ---------------------------------------------------------------- the tests

Deno.test("FLAC header: stream info, seek table (placeholders skipped), where the frames start", async () => {
  const { bytes, total } = flacFile({ seek: 100, id3: true });
  const f = new Blob([bytes]);
  const hd = await parseFlacHeader(f);
  assertEquals([hd.sr, hd.ch, hd.bps, hd.total, hd.minBlock, hd.maxBlock], [SR, 2, 16, total, B, B]);
  assertEquals(hd.infoAt, 138 + 4 + 4);                                  // ID3 (138 bytes), "fLaC", block header
  assertEquals(hd.seek.length, 20);
  assertEquals(hd.seek[0], { s: 0, o: hd.first });
  assertEquals(new Uint8Array(await f.slice(hd.seek[7].o, hd.seek[7].o + 2).arrayBuffer()), Uint8Array.from([0xff, 0xf8]));
  assertEquals(await parseFlacHeader(new Blob([new Uint8Array(100)])), null);
});

Deno.test("FLAC frame header: number, block size, checksum, and it must fit the stream", async () => {
  const { bytes } = flacFile();
  const hd = await parseFlacHeader(new Blob([bytes]));
  const h0 = flacFrameHeader(bytes, hd.first, hd);
  assertEquals([h0.s, h0.n], [0, B]);
  const f = frameHeader(1234, B, false);
  assertEquals(flacFrameHeader(f, 0, hd).s, 1234 * B);
  const bad = f.slice(); bad[bad.length - 1] ^= 1;
  assertEquals(flacFrameHeader(bad, 0, hd), null);                      // checksum
  const mono = f.slice(); mono[3] = (0 << 4) | (4 << 1); mono[mono.length - 1] = crc8([...mono.subarray(0, mono.length - 1)]);
  assertEquals(flacFrameHeader(mono, 0, hd), null);                     // a mono frame in a stereo stream
  const last = frameHeader(1999, 852, true);
  assertEquals(flacFrameHeader(last, 0, hd).n, 852);
});

Deno.test("FLAC source: any sample, read anywhere, with no seek table (found by narrowing down)", async () => {
  fakeDecoder();
  const { bytes, total } = flacFile();
  const s = await open(bytes);
  assert(s, "opened");
  assertEquals([s.kind, s.sr, s.n, s.channels], ["flac", SR, total, 2]);
  await expectReads(s, total);
  // the cache: pieces fetched apart agree
  const a = await s.readSamples(88000, 89500), b = await s.readSamples(88700, 92000);
  for (let i = 700; i < 1500; i++) assertEquals(a[i], b[i - 700]);
});

Deno.test("FLAC source: with a seek table, a wrong seek point, an ID3 tag in front, a header-looking thing in the sound", async () => {
  fakeDecoder();
  const { bytes, total } = flacFile({ seek: 100, id3: true, plantAt: 1300 });
  // break one seek point: it points into the middle of a frame
  const hd = await parseFlacHeader(new Blob([bytes]));
  const p = bytes.indexOf(0x03, 138 + 8 + 34) + 4 + 5 * 18 + 8;         // seek point 5's offset
  bytes.set(be(hd.seek[5].o - hd.first + 77, 8), p);
  const s = await open(bytes);
  assert(s, "opened");
  await expectReads(s, total);
  const x = await s.readRaw(500 * B + 10, 500 * B + 20);                 // right where the broken point said
  assertEquals(x[0], val(500 * B + 10) / 32768);
  const y = await s.readRaw(1300 * B, 1301 * B + 5);                     // the frame with the planted header in it
  assertEquals(y[B + 4], val(1301 * B + 4) / 32768);
});

Deno.test("FLAC source: a browser that can't decode the pieces -> decoded whole instead", async () => {
  globalThis.OfflineAudioContext = class { decodeAudioData() { return Promise.reject(new Error("EncodingError")); } };
  assertEquals(await open(flacFile().bytes), null);
});
