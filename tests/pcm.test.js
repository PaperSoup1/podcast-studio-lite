import { assert, assertEquals } from "jsr:@std/assert@1";
import { parsePcmHeader, WavSource } from "../js/media.js";

// ---------------------------------------------------------------- made-up files, byte for byte

const enc = (s) => new TextEncoder().encode(s);
const cat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
const u32be = (v) => new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const u16be = (v) => new Uint8Array([(v >> 8) & 255, v & 255]);
const u64be = (v) => cat(u32be(Math.floor(v / 2 ** 32)), u32be(v % 2 ** 32));

/** a sample rate as an 80-bit extended float */
function ext80(sr) {
  const e = Math.floor(Math.log2(sr)), m = BigInt(sr) << BigInt(63 - e);
  const b = new Uint8Array(10);
  b[0] = ((16383 + e) >> 8) & 0x7f; b[1] = (16383 + e) & 255;
  for (let i = 0; i < 8; i++) b[2 + i] = Number((m >> BigInt(56 - 8 * i)) & 255n);
  return b;
}

/** frames of `ch` channels: channel c of frame i is wave(i, c) in -1..1 */
const wave = (i, c) => Math.sin(i * 0.05 + c) * 0.8;
const N = 1000;

/** the samples as bytes: int of `bits` (or float when `float`), big- or little-endian */
function samples(ch, bits, { le = false, float = false, unsigned8 = false } = {}) {
  const b = new Uint8Array(N * ch * (bits / 8)), dv = new DataView(b.buffer);
  for (let i = 0, o = 0; i < N; i++) for (let c = 0; c < ch; c++, o += bits / 8) {
    const x = wave(i, c);
    if (float) bits === 32 ? dv.setFloat32(o, x, le) : dv.setFloat64(o, x, le);
    else if (bits === 8) dv.setUint8(o, unsigned8 ? Math.round(x * 127) + 128 : Math.round(x * 127) & 255);
    else if (bits === 16) dv.setInt16(o, Math.round(x * 32767), le);
    else if (bits === 24) { const v = Math.round(x * 8388607) & 0xffffff; const t = [v >> 16 & 255, v >> 8 & 255, v & 255]; b.set(le ? t.reverse() : t, o); }
    else dv.setInt32(o, Math.round(x * 2147483647), le);
  }
  return b;
}

const chunk = (id, body) => cat(enc(id), u32be(body.length), body, body.length & 1 ? new Uint8Array(1) : new Uint8Array(0));

function aiff({ ch = 2, bits = 16, sr = 44100, comp = null, data, commLast = false, extra = [] }) {
  const comm = chunk("COMM", cat(u16be(ch), u32be(N), u16be(bits), ext80(sr), comp ? cat(enc(comp), new Uint8Array([0, 0])) : new Uint8Array(0)));
  const ssnd = chunk("SSND", cat(u32be(0), u32be(0), data));
  const body = cat(enc(comp ? "AIFC" : "AIFF"), ...extra, ...(commLast ? [ssnd, comm] : [comm, ssnd]));
  return cat(enc("FORM"), u32be(body.length), body);
}

function caf({ ch = 2, bits = 16, sr = 48000, float = false, le = false, fmt = "lpcm", data, open = false }) {
  const desc = new Uint8Array(32), dv = new DataView(desc.buffer);
  dv.setFloat64(0, sr); desc.set(enc(fmt), 8);
  dv.setUint32(12, (float ? 1 : 0) | (le ? 2 : 0)); dv.setUint32(16, ch * bits / 8); dv.setUint32(20, 1); dv.setUint32(24, ch); dv.setUint32(28, bits);
  const dataBody = cat(u32be(0), data);
  return cat(enc("caff"), u16be(1), u16be(0), enc("desc"), u64be(32), desc, enc("data"), open ? new Uint8Array(8).fill(255) : u64be(dataBody.length), dataBody);
}

function wav64(ch = 1) {
  const data = samples(ch, 64, { le: true, float: true });
  const fmt = new Uint8Array(16), dv = new DataView(fmt.buffer);
  dv.setUint16(0, 3, true); dv.setUint16(2, ch, true); dv.setUint32(4, 44100, true); dv.setUint32(8, 44100 * ch * 8, true); dv.setUint16(12, ch * 8, true); dv.setUint16(14, 64, true);
  const le32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };
  const body = cat(enc("WAVE"), enc("fmt "), le32(16), fmt, enc("data"), le32(data.length), data);
  return cat(enc("RIFF"), le32(body.length), body);
}

const file = (bytes, name) => { const f = new Blob([bytes]); Object.defineProperty(f, "name", { value: name }); return f; };

/** opened like a recording: every sample is the mono mix of the made-up channels, to the file's precision */
async function check(bytes, name, { ch = 2, sr, tol, kind }) {
  const s = await WavSource.open(file(bytes, name));
  assert(s, `${name} opened`);
  assertEquals([s.kind, s.sr, s.n, s.channels], [kind, sr, N, ch]);
  const x = await s.readRaw(0, N);
  for (let i = 0; i < N; i++) {
    let want = 0;
    for (let c = 0; c < ch; c++) want += wave(i, c) / ch;
    if (Math.abs(x[i] - want) > tol) throw new Error(`${name} sample ${i}: ${x[i]} instead of ${want}`);
  }
  // and from the middle, through the cache
  const y = await s.readSamples(500, 510);
  assert(Math.abs(y[0] - x[500]) < 1e-9);
}

// ---------------------------------------------------------------- the tests

Deno.test("AIFF: 8, 16, 24 and 32-bit big-endian, mono and stereo, any sample rate", async () => {
  await check(aiff({ bits: 16, data: samples(2, 16) }), "a.aiff", { sr: 44100, tol: 1e-4, kind: "aiff" });
  await check(aiff({ ch: 1, bits: 24, sr: 48000, data: samples(1, 24) }), "a.aif", { ch: 1, sr: 48000, tol: 1e-6, kind: "aiff" });
  await check(aiff({ bits: 32, sr: 96000, data: samples(2, 32) }), "a.aiff", { sr: 96000, tol: 1e-6, kind: "aiff" });
  await check(aiff({ ch: 1, bits: 8, sr: 22050, data: samples(1, 8) }), "a.aiff", { ch: 1, sr: 22050, tol: 0.02, kind: "aiff" });   // signed (8 bits: steps of 1/128)
  await check(aiff({ ch: 1, bits: 16, sr: 8000, data: samples(1, 16) }), "a.aiff", { ch: 1, sr: 8000, tol: 1e-4, kind: "aiff" });
});

Deno.test("AIFF: other chunks before, and the sound chunk before the format chunk", async () => {
  const extra = [chunk("MARK", new Uint8Array(7)), chunk("ID3 ", new Uint8Array(301).fill(0xff))];
  await check(aiff({ data: samples(2, 16), commLast: true, extra }), "a.aiff", { sr: 44100, tol: 1e-4, kind: "aiff" });
});

Deno.test("AIFF-C: little-endian (sowt), 32/64-bit float, 24-bit (in24); compressed ones are left to the browser", async () => {
  await check(aiff({ comp: "sowt", data: samples(2, 16, { le: true }) }), "a.aifc", { sr: 44100, tol: 1e-4, kind: "aiff" });
  await check(aiff({ comp: "fl32", bits: 32, data: samples(2, 32, { float: true }) }), "a.aifc", { sr: 44100, tol: 1e-7, kind: "aiff" });
  await check(aiff({ comp: "FL64", bits: 64, data: samples(2, 64, { float: true }) }), "a.aifc", { sr: 44100, tol: 1e-7, kind: "aiff" });
  await check(aiff({ comp: "in24", bits: 24, data: samples(2, 24) }), "a.aifc", { sr: 44100, tol: 1e-6, kind: "aiff" });
  assertEquals((await parsePcmHeader(file(aiff({ comp: "ulaw", bits: 16, data: samples(2, 8) }), "a.aifc"))).unsupported, "AIFF-C ulaw");
  assertEquals(await WavSource.open(file(aiff({ comp: "ima4", bits: 16, data: samples(2, 8) }), "a.aifc")), null);
});

Deno.test("CAF: big- and little-endian integers, floats, data that runs to the end of the file", async () => {
  await check(caf({ le: true, data: samples(2, 16, { le: true }) }), "a.caf", { sr: 48000, tol: 1e-4, kind: "caf" });
  await check(caf({ bits: 24, data: samples(2, 24) }), "a.caf", { sr: 48000, tol: 1e-6, kind: "caf" });
  await check(caf({ ch: 1, bits: 32, float: true, le: true, sr: 44100, data: samples(1, 32, { float: true, le: true }) }), "a.caf", { ch: 1, sr: 44100, tol: 1e-7, kind: "caf" });
  await check(caf({ bits: 64, float: true, data: samples(2, 64, { float: true }) }), "a.caf", { sr: 48000, tol: 1e-7, kind: "caf" });
  await check(caf({ open: true, data: samples(2, 16) }), "a.caf", { sr: 48000, tol: 1e-4, kind: "caf" });
  assertEquals((await parsePcmHeader(file(caf({ fmt: "aac ", data: samples(2, 16) }), "a.caf"))).unsupported, "CAF aac");
});

Deno.test("WAV: 64-bit float too; files are told apart by what's in them, not their name", async () => {
  await check(wav64(1), "a.wav", { ch: 1, sr: 44100, tol: 1e-7, kind: "wav" });
  await check(aiff({ data: samples(2, 16) }), "really-an-aiff.wav", { sr: 44100, tol: 1e-4, kind: "aiff" });
  assertEquals(await parsePcmHeader(file(enc("ID3\u0004 not a pcm file at all"), "a.mp3")), null);
});

Deno.test("a WAV or AIFF whose drive is unplugged: a plain message, nothing cached; plugged back in, it reads again", async () => {
  const blob = new Blob([aiff({ data: samples(2, 16) })]);
  const f = { size: blob.size, name: "host.aiff", type: "", gone: false,
    slice(a, b) { const s = blob.slice(a, b); return { arrayBuffer: () => (f.gone ? Promise.reject(new DOMException("The requested file could not be read.", "NotReadableError")) : s.arrayBuffer()) }; } };
  const s = await WavSource.open(f);
  f.gone = true;
  const err = await s.readSamples(100, 200).then(() => null, (e) => e);
  assert(err?.fileGone && err.message.includes("host.aiff"), String(err?.message));
  f.gone = false;
  const x = await s.readSamples(100, 200);
  assert(Math.abs(x[0] - (wave(100, 0) + wave(100, 1)) / 2) < 1e-4);
});
