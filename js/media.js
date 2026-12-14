// Media files -> audio sources you can read sample-accurately without loading whole files into memory.
//   WAV, AIFF, CAF (plain samples): read straight from the file (random access, any length)
//   MP4/MOV/M4A (AAC): demuxed here, decoded on demand with WebCodecs (or the browser's AAC decoder via ADTS)
//   MP3   : every frame found once, then decoded a few seconds at a time by the browser
//   FLAC  : frames found by their sample number when needed, decoded a few seconds at a time
//   other : decoded once by the browser (fine for normal-length audio files)
// Plus waveform peaks (several zoom levels) and a 10 ms loudness envelope per track.

const EXT = (n) => (String(n).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || "";
export const VIDEO_EXT = ["mp4", "mov", "m4v", "webm", "mkv", "3gp"];
export const AUDIO_EXT = ["wav", "wave", "bwf", "mp3", "m4a", "m4b", "aac", "flac", "ogg", "oga", "opus", "weba", "aif", "aiff", "aifc", "caf"];
export const SUB_EXT = ["srt", "vtt", "sbv", "ass", "ssa"];

export function classify(file) {
  const e = EXT(file.name);
  if (SUB_EXT.includes(e)) return "subs";
  if (e === "md" || e === "txt" || e === "json") return "log";
  if (VIDEO_EXT.includes(e)) return "video";
  if (AUDIO_EXT.includes(e)) return "audio";
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("audio/")) return "audio";
  return null;
}

export { personFromName } from "./intake.js";

// ---------------------------------------------------------------- block cache (1 s blocks, LRU)

class BlockCache {
  constructor(sr, fetchFn, maxBlocks = 96) { this.sr = sr; this.fetch = fetchFn; this.max = maxBlocks; this.m = new Map(); this.inflight = new Map(); }
  async get(s0, s1) {
    const B = this.sr, out = new Float32Array(Math.max(0, s1 - s0));
    if (!out.length) return out;
    const b0 = Math.floor(Math.max(0, s0) / B), b1 = Math.floor(Math.max(0, s1 - 1) / B);
    const need = [];
    for (let b = b0; b <= b1; b++) if (!this.m.has(b)) need.push(b);
    // fetch missing blocks in contiguous runs
    let i = 0;
    const jobs = [];
    while (i < need.length) {
      let j = i;
      while (j + 1 < need.length && need[j + 1] === need[j] + 1 && j - i < 30) j++;
      jobs.push(this._run(need[i], need[j]));
      i = j + 1;
    }
    await Promise.all(jobs);
    for (let b = b0; b <= b1; b++) {
      const blk = this.m.get(b);
      if (!blk) continue;
      this.m.delete(b); this.m.set(b, blk);                   // LRU touch
      const bs = b * B;
      const from = Math.max(s0, bs), to = Math.min(s1, bs + blk.length);
      if (to > from) out.set(blk.subarray(from - bs, to - bs), from - s0);
    }
    return out;
  }
  _run(bA, bB) {
    const key = bA + ":" + bB;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = (async () => {
      const B = this.sr;
      const pcm = await this.fetch(bA * B, (bB + 1) * B);
      for (let b = bA; b <= bB; b++) {
        const off = (b - bA) * B;
        this.m.set(b, pcm.slice(off, Math.min(pcm.length, off + B)));
      }
      while (this.m.size > this.max) this.m.delete(this.m.keys().next().value);
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

class Source {
  /** @param fetchFn (s0,s1) => Promise<Float32Array> mono */
  init(sr, n, fetchFn) {
    this.sr = sr; this.n = n; this.duration = n / sr;
    this._fetch = fetchFn;
    this.cache = new BlockCache(sr, fetchFn);
  }
  /** mono samples [s0,s1) as Float32Array (zeros outside the file) */
  readSamples(s0, s1) { return this.cache.get(Math.round(s0), Math.round(s1)); }
  read(t0, t1) { return this.readSamples(Math.round(t0 * this.sr), Math.round(t1 * this.sr)); }
  /** uncached (for one-pass scans like peak building) */
  readRaw(s0, s1) { return this._fetch(s0, s1); }
}

// ---------------------------------------------------------------- WAV (and AIFF / CAF below)

async function u8(file, a, b) {
  try { return new Uint8Array(await file.slice(a, b).arrayBuffer()); }
  catch (e) { throw readError(file, e); }
}

/**
 * A file that can't be read any more (its drive unplugged, the file moved, deleted or changed since it was opened):
 * browsers say NotFoundError (Safari), NotReadableError (the standard one) or SecurityError. Said in plain words, and
 * marked (fileGone) so nothing takes it for damage in the file: plugged back in, the same File reads again.
 */
function readError(file, e) {
  if (!["NotFoundError", "NotReadableError", "SecurityError"].includes(e?.name)) return e;
  const x = new Error(`Can't read “${file.name}” any more: is the drive or folder it's on still connected? Plug it back in and try again.`);
  x.fileGone = true; x.cause = e;
  return x;
}

export async function parseWavHeader(file) {
  let headLen = Math.min(file.size, 1 << 16);
  let buf = await u8(file, 0, headLen);
  let dv = new DataView(buf.buffer);
  const tag = (o) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (!["RIFF", "RF64", "BW64"].includes(tag(0)) || tag(8) !== "WAVE") return null;
  let off = 12, fmt = null, dataOff = -1, dataSize = 0, ds64 = 0;
  while (off + 8 <= file.size) {
    if (off + 8 > buf.length) { headLen = Math.min(file.size, off + (1 << 16)); buf = await u8(file, 0, headLen); dv = new DataView(buf.buffer); }
    const id = tag(off);
    const size = dv.getUint32(off + 4, true);
    if (id === "ds64") ds64 = dv.getUint32(off + 16, true) + dv.getUint32(off + 20, true) * 2 ** 32;
    if (id === "fmt ") {
      let format = dv.getUint16(off + 8, true);
      const ch = dv.getUint16(off + 10, true), sr = dv.getUint32(off + 12, true), align = dv.getUint16(off + 20, true), bits = dv.getUint16(off + 22, true);
      if (format === 0xfffe && size >= 40) format = dv.getUint16(off + 32, true);
      fmt = { format, ch, sr, align, bits };
    }
    if (id === "data") {
      dataOff = off + 8;
      dataSize = size === 0xffffffff || (tag(0) !== "RIFF" && ds64) ? ds64 || file.size - dataOff : size;
      if (dataOff + dataSize > file.size) dataSize = file.size - dataOff;
      break;
    }
    off += 8 + size + (size & 1);
  }
  if (!fmt || dataOff < 0) return null;
  const ok = (fmt.format === 1 && [8, 16, 24, 32].includes(fmt.bits)) || (fmt.format === 3 && (fmt.bits === 32 || fmt.bits === 64));
  if (!ok) {
    return { unsupported: `WAV format ${fmt.format}/${fmt.bits}-bit` };
  }
  return { ...fmt, kind: "wav", dataOff, frames: Math.floor(dataSize / fmt.align) };
}

// ---------------------------------------------------------------- AIFF / AIFF-C / CAF: plain samples as well (Mac apps' uncompressed files)

const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const tag4 = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** an 80-bit extended float (how AIFF writes its sample rate) */
function ext80(b, o) {
  const e = ((b[o] & 0x7f) << 8) | b[o + 1];
  let m = 0;
  for (let i = 0; i < 8; i++) m = m * 256 + b[o + 2 + i];
  return e || m ? (b[o] & 0x80 ? -1 : 1) * m * 2 ** (e - 16383 - 63) : 0;
}

export async function parseAiffHeader(file) {
  const h0 = await u8(file, 0, Math.min(file.size, 12));
  if (h0.length < 12 || tag4(h0, 0) !== "FORM" || !["AIFF", "AIFC"].includes(tag4(h0, 8))) return null;
  const aifc = tag4(h0, 8) === "AIFC";
  let off = 12, comm = null, dataOff = -1, dataSize = 0;
  for (let n = 0; off + 8 <= file.size && n < 10000 && (!comm || dataOff < 0); n++) {
    const c = await u8(file, off, Math.min(file.size, off + 8 + 64));
    const id = tag4(c, 0), size = be32(c, 4);
    if (id === "COMM" && c.length >= 26) {
      comm = { ch: (c[8] << 8) | c[9], frames: be32(c, 10), bits: (c[14] << 8) | c[15], sr: Math.round(ext80(c, 16)), comp: aifc && c.length >= 30 ? tag4(c, 26) : "NONE" };
    }
    if (id === "SSND" && c.length >= 16) {
      dataOff = off + 16 + be32(c, 8);
      if (size < 8 || off + 8 + size > file.size) { dataSize = file.size - dataOff; break; }      // written without its size
      dataSize = size - 8 - be32(c, 8);
    }
    off += 8 + size + (size & 1);
  }
  if (!comm || dataOff < 0 || !comm.ch || !comm.sr) return null;
  let format = 1, be = true, s8 = true, bits = Math.ceil(comm.bits / 8) * 8;     // 12- or 20-bit samples sit left-aligned in 2 or 3 bytes
  const k = comm.comp;
  if (k === "sowt") be = false;
  else if (k === "fl32" || k === "FL32") { format = 3; bits = 32; }
  else if (k === "fl64" || k === "FL64") { format = 3; bits = 64; }
  else if (k === "in24") bits = 24;
  else if (k === "in32") bits = 32;
  else if (k === "raw ") { s8 = false; bits = 8; }
  else if (k !== "NONE" && k !== "twos") return { unsupported: `AIFF-C ${k.trim()}` };
  if (![8, 16, 24, 32, 64].includes(bits) || (bits === 64 && format !== 3)) return { unsupported: `AIFF ${comm.bits}-bit` };
  const align = comm.ch * (bits / 8), fit = Math.floor(Math.max(0, dataSize) / align);
  return { kind: "aiff", format, ch: comm.ch, sr: comm.sr, align, bits, be, s8, dataOff, frames: comm.frames ? Math.min(comm.frames, fit) : fit };
}

export async function parseCafHeader(file) {
  const h0 = await u8(file, 0, Math.min(file.size, 8));
  if (h0.length < 8 || tag4(h0, 0) !== "caff") return null;
  let off = 8, desc = null, dataOff = -1, dataSize = 0;
  for (let n = 0; off + 12 <= file.size && n < 10000 && (!desc || dataOff < 0); n++) {
    const c = await u8(file, off, Math.min(file.size, off + 12 + 32));
    const id = tag4(c, 0), hi = be32(c, 4), lo = be32(c, 8);
    const size = hi >= 0x80000000 ? -1 : hi * 2 ** 32 + lo;                          // -1: the data runs to the end
    if (id === "desc" && c.length >= 44) {
      const dv = new DataView(c.buffer, c.byteOffset, c.byteLength);
      desc = { sr: dv.getFloat64(12), fmt: tag4(c, 20), flags: be32(c, 24), bpp: be32(c, 28), fpp: be32(c, 32), ch: be32(c, 36), bits: be32(c, 40) };
    }
    if (id === "data") {
      dataOff = off + 12 + 4;                                                         // after the edit count
      if (size < 0 || off + 12 + size > file.size) { dataSize = file.size - dataOff; break; }
      dataSize = size - 4;
    }
    if (size < 0) break;
    off += 12 + size;
  }
  if (!desc || dataOff < 0 || !desc.ch || !desc.sr) return null;
  if (desc.fmt !== "lpcm") return { unsupported: `CAF ${desc.fmt.trim()}` };
  const float = !!(desc.flags & 1), bytes = desc.bpp / desc.ch;
  if (desc.fpp !== 1 || desc.bits !== bytes * 8 || ![8, 16, 24, 32, 64].includes(desc.bits) || (float && desc.bits < 32) || (!float && desc.bits === 64)) {
    return { unsupported: `CAF ${desc.bits}-bit${float ? " float" : ""}` };
  }
  return { kind: "caf", format: float ? 3 : 1, ch: desc.ch, sr: Math.round(desc.sr), align: desc.bpp, bits: desc.bits, be: !(desc.flags & 2), s8: true, dataOff, frames: Math.floor(Math.max(0, dataSize) / desc.bpp) };
}

/** a WAV, AIFF or CAF file's layout (by what's in it, not its name): null if it's none of them */
export async function parsePcmHeader(file) {
  const t = tag4(await u8(file, 0, Math.min(file.size, 4)), 0);
  if (t === "RIFF" || t === "RF64" || t === "BW64") return parseWavHeader(file);
  if (t === "FORM") return parseAiffHeader(file);
  if (t === "caff") return parseCafHeader(file);
  return null;
}

/** interleaved samples -> mono: little-endian (WAV) or big-endian (AIFF, most CAF); 8-bit is unsigned in WAV, signed in AIFF and CAF */
function convertPCM(bytes, h, frames) {
  const out = new Float32Array(frames);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { ch, bits, format, align } = h, bps = bits / 8, inv = 1 / ch, le = !h.be;
  for (let i = 0; i < frames; i++) {
    let s = 0;
    const base = i * align;
    for (let c = 0; c < ch; c++) {
      const o = base + c * bps;
      if (bits === 16) s += dv.getInt16(o, le) / 32768;
      else if (bits === 24) {
        let v = le ? bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) : (bytes[o] << 16) | (bytes[o + 1] << 8) | bytes[o + 2];
        if (v & 0x800000) v |= ~0xffffff;
        s += v / 8388608;
      }
      else if (bits === 32) s += format === 3 ? dv.getFloat32(o, le) : dv.getInt32(o, le) / 2147483648;
      else if (bits === 64) s += dv.getFloat64(o, le);
      else s += h.s8 ? dv.getInt8(o) / 128 : (bytes[o] - 128) / 128;
    }
    out[i] = s * inv;
  }
  return out;
}

/** WAV, AIFF or CAF with plain samples: read straight from the file (random access, any length) */
export class WavSource extends Source {
  static async open(file) {
    const h = await parsePcmHeader(file);
    if (!h || h.unsupported || !h.frames) return null;
    const s = new WavSource();
    s.kind = h.kind; s.file = file; s.h = h; s.channels = h.ch;
    s.init(h.sr, h.frames, async (s0, s1) => {
      const out = new Float32Array(Math.max(0, s1 - s0));
      const a = Math.max(0, s0), b = Math.min(h.frames, s1);
      if (b <= a) return out;
      const bytes = await u8(file, h.dataOff + a * h.align, h.dataOff + b * h.align);
      out.set(convertPCM(bytes, h, Math.floor(bytes.length / h.align)), a - s0);
      return out;
    });
    return s;
  }
}

// ---------------------------------------------------------------- MP4 / MOV demux (enough for audio tracks + video info)

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex"]);

async function topBoxes(file) {
  const boxes = [];
  let off = 0;
  while (off + 8 <= file.size && boxes.length < 64) {
    const b = await u8(file, off, Math.min(file.size, off + 16));
    const dv = new DataView(b.buffer);
    let size = dv.getUint32(0), hdr = 8;
    const type = String.fromCharCode(b[4], b[5], b[6], b[7]);
    if (size === 1) { size = dv.getUint32(8) * 2 ** 32 + dv.getUint32(12); hdr = 16; }
    else if (size === 0) size = file.size - off;
    if (size < hdr) break;
    boxes.push({ type, off, size, hdr });
    off += size;
  }
  return boxes;
}

function parseBoxes(dv, start, end, visit, path = []) {
  let off = start;
  while (off + 8 <= end) {
    let size = dv.getUint32(off), hdr = 8;
    const type = String.fromCharCode(dv.getUint8(off + 4), dv.getUint8(off + 5), dv.getUint8(off + 6), dv.getUint8(off + 7));
    if (size === 1) { size = dv.getUint32(off + 8) * 2 ** 32 + dv.getUint32(off + 12); hdr = 16; }
    else if (size === 0) size = end - off;
    if (size < hdr || off + size > end) break;
    const box = { type, off, size, hdr, body: off + hdr, end: off + size };
    visit(box, path);
    if (CONTAINERS.has(type)) parseBoxes(dv, box.body, box.end, visit, [...path, type]);
    off += size;
  }
}

function readDescrLen(dv, o) {
  let len = 0, n = 0, b;
  do { b = dv.getUint8(o + n); len = (len << 7) | (b & 0x7f); n++; } while (b & 0x80 && n < 4);
  return { len, n };
}

function parseEsds(dv, start, end) {
  let o = start + 4;                                // version + flags
  let obj = 0, asc = null;
  while (o + 2 < end) {
    const tagv = dv.getUint8(o);
    const { len, n } = readDescrLen(dv, o + 1);
    const body = o + 1 + n;
    if (tagv === 0x03) {                            // ES_Descriptor
      let p = body + 2;
      const flags = dv.getUint8(p); p += 1;
      if (flags & 0x80) p += 2;
      if (flags & 0x40) p += 1 + dv.getUint8(p);
      if (flags & 0x20) p += 2;
      o = p; continue;
    }
    if (tagv === 0x04) { obj = dv.getUint8(body); o = body + 13; continue; }
    if (tagv === 0x05) { asc = new Uint8Array(dv.buffer, dv.byteOffset + body, len).slice(); break; }
    o = body + len;
  }
  return { obj, asc };
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
function parseASC(asc) {
  let bit = 0;
  const rd = (n) => { let v = 0; for (let i = 0; i < n; i++) { v = (v << 1) | ((asc[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; } return v; };
  let aot = rd(5);
  if (aot === 31) aot = 32 + rd(6);
  const fi = rd(4);
  const sr = fi === 15 ? rd(24) : AAC_RATES[fi];
  const ch = rd(4);
  return { aot, fi, sr, ch };
}

/** parse moov -> tracks with sample tables (offsets, sizes, times) */
export async function parseMp4(file) {
  const tops = await topBoxes(file);
  const moov = tops.find((b) => b.type === "moov");
  if (!moov || moov.size > 400 * 1024 * 1024) return null;
  const buf = await u8(file, moov.off, moov.off + moov.size);
  const dv = new DataView(buf.buffer);
  const tracks = [];
  let movieTs = 1000, t = null;
  parseBoxes(dv, 0, buf.length, (b) => {
    const v = dv.getUint8(b.body);
    switch (b.type) {
      case "mvhd": movieTs = dv.getUint32(b.body + (v === 1 ? 20 : 12)); break;
      case "trak": t = { stts: [], stsc: [], sizes: null, chunks: [], elst: [], ctts: null }; tracks.push(t); break;
      case "mdhd": t.ts = dv.getUint32(b.body + (v === 1 ? 20 : 12)); t.mdur = v === 1 ? dv.getUint32(b.body + 24) * 2 ** 32 + dv.getUint32(b.body + 28) : dv.getUint32(b.body + 16); break;
      case "hdlr": t.handler = String.fromCharCode(...buf.subarray(b.body + 8, b.body + 12)); break;
      case "elst": {
        const n = dv.getUint32(b.body + 4);
        let o = b.body + 8;
        for (let i = 0; i < n; i++) {
          if (v === 1) { t.elst.push({ dur: dv.getUint32(o) * 2 ** 32 + dv.getUint32(o + 4), mt: Number(dv.getBigInt64(o + 8)) }); o += 20; }
          else { t.elst.push({ dur: dv.getUint32(o), mt: dv.getInt32(o + 4) }); o += 12; }
        }
        break;
      }
      case "stsd": {
        const e = b.body + 8;                          // first sample entry
        t.codec = String.fromCharCode(...buf.subarray(e + 4, e + 8));
        if (t.handler === "soun") {
          const qv = dv.getUint16(e + 16);
          t.ch = dv.getUint16(e + 24); t.sr = dv.getUint32(e + 32) >>> 16;
          let child = e + 36 + (qv === 1 ? 16 : qv === 2 ? 36 : 0);
          if (qv === 2) { t.sr = dv.getFloat64(e + 40); t.ch = dv.getUint32(e + 48); }
          const entEnd = e + dv.getUint32(e);
          while (child + 8 <= entEnd) {
            const sz = dv.getUint32(child), ty = String.fromCharCode(...buf.subarray(child + 4, child + 8));
            if (sz < 8) break;
            if (ty === "esds") Object.assign(t, parseEsds(dv, child + 8, child + sz));
            if (ty === "wave") {                       // QuickTime wraps esds inside 'wave'
              let c2 = child + 8;
              while (c2 + 8 <= child + sz) {
                const s2 = dv.getUint32(c2), t2 = String.fromCharCode(...buf.subarray(c2 + 4, c2 + 8));
                if (s2 < 8) break;
                if (t2 === "esds") Object.assign(t, parseEsds(dv, c2 + 8, c2 + s2));
                c2 += s2;
              }
            }
            if (ty === "dOps") t.dops = buf.slice(child + 8, child + sz);
            child += sz;
          }
        } else if (t.handler === "vide") { t.width = dv.getUint16(e + 32); t.height = dv.getUint16(e + 34); }
        break;
      }
      case "stts": { const n = dv.getUint32(b.body + 4); for (let i = 0; i < n; i++) t.stts.push([dv.getUint32(b.body + 8 + i * 8), dv.getUint32(b.body + 12 + i * 8)]); break; }
      case "stsc": { const n = dv.getUint32(b.body + 4); for (let i = 0; i < n; i++) t.stsc.push([dv.getUint32(b.body + 8 + i * 12), dv.getUint32(b.body + 12 + i * 12)]); break; }
      case "stsz": {
        const fixed = dv.getUint32(b.body + 4), n = dv.getUint32(b.body + 8);
        t.count = n;
        if (fixed) t.fixedSize = fixed;
        else { t.sizes = new Uint32Array(n); for (let i = 0; i < n; i++) t.sizes[i] = dv.getUint32(b.body + 12 + i * 4); }
        break;
      }
      case "stco": { const n = dv.getUint32(b.body + 4); t.chunks = new Float64Array(n); for (let i = 0; i < n; i++) t.chunks[i] = dv.getUint32(b.body + 8 + i * 4); break; }
      case "co64": { const n = dv.getUint32(b.body + 4); t.chunks = new Float64Array(n); for (let i = 0; i < n; i++) t.chunks[i] = dv.getUint32(b.body + 8 + i * 8) * 2 ** 32 + dv.getUint32(b.body + 12 + i * 8); break; }
    }
  });
  for (const tr of tracks) {
    tr.movieTs = movieTs;
    tr.duration = tr.ts ? tr.mdur / tr.ts : 0;
    if (tr.handler === "vide" && tr.count && tr.duration) tr.fps = tr.count / tr.duration;
    // presentation offset from the edit list (empty edit = delay, media_time = skipped priming)
    let off = 0;
    for (const e of tr.elst) {
      if (e.mt === -1) off += e.dur / movieTs;
      else { off -= e.mt / tr.ts; break; }
    }
    tr.offset = off;
  }
  return { tracks, movieTs };
}

/** expand a track's sample tables -> {off:Float64Array, size:Uint32Array, pts:Float64Array (s), dur:Float64Array (s)} */
function sampleTable(tr) {
  const n = tr.count || 0;
  const off = new Float64Array(n), size = new Uint32Array(n), pts = new Float64Array(n), dur = new Float64Array(n);
  let k = 0, dts = 0;
  for (const [cnt, d] of tr.stts) for (let i = 0; i < cnt && k < n; i++, k++) { pts[k] = dts / tr.ts + tr.offset; dur[k] = d / tr.ts; dts += d; }
  k = 0;
  for (let ci = 0; ci < tr.chunks.length && k < n; ci++) {
    let spc = 0;
    for (const [first, s] of tr.stsc) { if (first - 1 <= ci) spc = s; else break; }
    let o = tr.chunks[ci];
    for (let i = 0; i < spc && k < n; i++, k++) {
      const sz = tr.sizes ? tr.sizes[k] : tr.fixedSize;
      off[k] = o; size[k] = sz; o += sz;
    }
  }
  return { off, size, pts, dur, n };
}

function adtsHeader(len, aot, fi, ch) {
  const full = len + 7, p = aot === 5 || aot === 29 ? 1 : Math.max(0, Math.min(3, aot - 1));   // HE-AAC rides on an LC header
  return new Uint8Array([0xff, 0xf1, (p << 6) | (fi << 2) | ((ch >> 2) & 1), ((ch & 3) << 6) | (full >> 11), (full >> 3) & 0xff, ((full & 7) << 5) | 0x1f, 0xfc]);
}

let _offline = null;
function offlineCtx(sr) {
  try { return new OfflineAudioContext(1, 1, sr); } catch { return _offline || (_offline = new OfflineAudioContext(1, 1, 44100)); }
}

export class Mp4AudioSource extends Source {
  static async open(file, mp4) {
    mp4 = mp4 || (await parseMp4(file));
    const tr = mp4?.tracks.find((t) => t.handler === "soun" && t.count);
    if (!tr) return null;
    const isAAC = tr.codec === "mp4a" && tr.asc && (tr.obj === 0x40 || tr.obj === 0x67 || tr.obj === 0x66);
    if (!isAAC) return null;
    const asc = parseASC(tr.asc);
    const s = new Mp4AudioSource();
    s.kind = "mp4"; s.file = file; s.track = tr; s.asc = asc; s.channels = asc.ch || tr.ch || 1;
    s.tab = sampleTable(tr);
    s.codec = `mp4a.40.${asc.aot}`;
    s.frameLen = asc.aot === 5 || asc.aot === 29 ? 2048 : 1024;
    let sr = asc.sr || tr.sr;
    s.mode = null;
    if (typeof AudioDecoder !== "undefined") {
      try {
        const sup = await AudioDecoder.isConfigSupported({ codec: s.codec, sampleRate: sr, numberOfChannels: s.channels, description: tr.asc });
        if (sup.supported) s.mode = "webcodecs";
      } catch { /* fall through */ }
    }
    if (!s.mode) s.mode = "adts";
    if (asc.aot === 5 || asc.aot === 29) sr *= 2;              // HE-AAC decodes at twice the core rate
    s.outSr = sr;
    const end = s.tab.n ? s.tab.pts[s.tab.n - 1] + s.tab.dur[s.tab.n - 1] : tr.duration;
    s.queue = Promise.resolve();
    s.init(sr, Math.round(end * sr), (s0, s1) => { const p = s.queue.then(() => s._decode(s0, s1)); s.queue = p.catch(() => {}); return p; });
    return s;
  }

  _frames(s0, s1) {
    const { pts, n } = this.tab, t0 = s0 / this.sr, t1 = s1 / this.sr;
    let lo = 0, hi = n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m] + this.tab.dur[m] > t0) hi = m; else lo = m + 1; }
    const k0 = Math.max(0, lo - 3);
    let k1 = lo;
    while (k1 < n - 1 && pts[k1 + 1] < t1) k1++;
    return [k0, Math.min(n - 1, k1 + 1)];
  }

  async _bytes(k0, k1) {
    const { off, size } = this.tab;
    const parts = [];
    let i = k0;
    while (i <= k1) {
      let j = i;
      while (j < k1 && off[j + 1] === off[j] + size[j] && off[j + 1] + size[j + 1] - off[i] < 4 * 1024 * 1024) j++;
      parts.push({ i, j, data: await u8(this.file, off[i], off[j] + size[j]) });
      i = j + 1;
    }
    return (k) => { for (const p of parts) if (k >= p.i && k <= p.j) { const o = off[k] - off[p.i]; return p.data.subarray(o, o + size[k]); } return null; };
  }

  async _decode(s0, s1) {
    const out = new Float32Array(Math.max(0, s1 - s0));
    if (s1 <= 0 || s0 >= this.n || !out.length) return out;
    const [k0, k1] = this._frames(Math.max(0, s0), Math.min(this.n, s1));
    const get = await this._bytes(k0, k1);
    const place = (pcm, startSample) => {
      const a = Math.max(startSample, s0), b = Math.min(startSample + pcm.length, s1);
      if (b > a) out.set(pcm.subarray(a - startSample, b - startSample), a - s0);
    };
    if (this.mode === "webcodecs") {
      try {
        await this._decodeWC(k0, k1, get, place);
        return out;
      } catch (e) {
        console.warn("WebCodecs decode failed, using the browser's AAC decoder", e);
        this.mode = "adts";
      }
    }
    // ADTS: wrap the raw AAC frames, let decodeAudioData do it, align the result to the END of the last frame
    const { aot, fi, ch } = this.asc;
    const chunks = [];
    let total = 0;
    for (let k = k0; k <= k1; k++) {
      const f = get(k);
      const hd = adtsHeader(f.length, aot, fi === 15 ? 4 : fi, ch || 1);
      chunks.push(hd, f); total += hd.length + f.length;
    }
    const buf = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { buf.set(c, o); o += c.length; }
    const ab = await offlineCtx(this.sr).decodeAudioData(buf.buffer);
    const pcm = mixDown(ab);
    const endSample = Math.round((this.tab.pts[k1] + this.tab.dur[k1]) * this.sr);
    const expected = Math.round((this.tab.pts[k1] + this.tab.dur[k1] - this.tab.pts[k0]) * this.sr);
    const use = pcm.length > expected ? pcm.subarray(pcm.length - expected) : pcm;
    place(use, endSample - use.length);
    return out;
  }

  _decodeWC(k0, k1, get, place) {
    return new Promise((resolve, reject) => {
      const tr = this.track;
      let failed = false;
      const dec = new AudioDecoder({
        output: (ad) => {
          try {
            const n = ad.numberOfFrames, chn = ad.numberOfChannels, sr = ad.sampleRate;
            const mono = new Float32Array(n);
            const tmp = new Float32Array(n);
            for (let c = 0; c < chn; c++) {
              ad.copyTo(tmp, { planeIndex: c, format: "f32-planar" });
              for (let i = 0; i < n; i++) mono[i] += tmp[i] / chn;
            }
            const start = Math.round((ad.timestamp / 1e6) * this.sr);
            place(sr === this.sr ? mono : resampleLinear(mono, sr, this.sr), start);
          } catch (e) { failed = true; reject(e); }
          finally { ad.close(); }
        },
        error: (e) => { failed = true; reject(e); },
      });
      dec.configure({ codec: this.codec, sampleRate: this.asc.sr || tr.sr, numberOfChannels: this.channels, description: tr.asc });
      for (let k = k0; k <= k1; k++) {
        dec.decode(new EncodedAudioChunk({ type: "key", timestamp: Math.round(this.tab.pts[k] * 1e6), duration: Math.round(this.tab.dur[k] * 1e6), data: get(k) }));
      }
      dec.flush().then(() => { dec.close(); if (!failed) resolve(); }, (e) => { try { dec.close(); } catch { /* closed */ } reject(e); });
    });
  }
}

function mixDown(ab) {
  const n = ab.length, ch = ab.numberOfChannels;
  if (ch === 1) return ab.getChannelData(0).slice();
  const out = new Float32Array(n);
  for (let c = 0; c < ch; c++) { const d = ab.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / ch; }
  return out;
}

export function resampleLinear(x, from, to) {
  if (from === to) return x;
  const n = Math.round((x.length * to) / from), out = new Float32Array(n), r = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * r, k = Math.floor(p), f = p - k;
    out[i] = (x[k] || 0) * (1 - f) + (x[k + 1] ?? x[k] ?? 0) * f;
  }
  return out;
}

// ---------------------------------------------------------------- MP3: every frame found once, then decoded a few seconds at a time
// (decoding a whole MP3 at once takes about 50 times its size in memory: over 3 GB for an hour)

const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };   // MPEG-1, -2, -2.5
const MP3_KBPS1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_DECODER_DELAY = 529;          // samples every MP3 decoder's filter bank adds in front

/** an MPEG layer III frame header at b[o] -> {ver, v1, sr, spf, size, mono} (null if there isn't one) */
export function mp3Header(b, o) {
  if (o < 0 || o + 4 > b.length || b[o] !== 0xff || (b[o + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[o + 1] >> 3) & 3;
  if (ver === 1 || ((b[o + 1] >> 1) & 3) !== 1) return null;            // reserved version, or not layer III
  const bi = b[o + 2] >> 4, si = (b[o + 2] >> 2) & 3;
  if (bi === 0 || bi === 15 || si === 3) return null;                    // free-format or bad bit rate, reserved sample rate
  const v1 = ver === 3, sr = MP3_RATES[ver][si], spf = v1 ? 1152 : 576;
  const size = Math.floor(((spf / 8) * (v1 ? MP3_KBPS1 : MP3_KBPS2)[bi] * 1000) / sr) + ((b[o + 2] >> 1) & 1);
  return { ver, v1, sr, spf, size, mono: b[o + 3] >> 6 === 3 };
}

/** three frames of the same kind in a row from b[o], or frames right up to the end of the file (`left` bytes from o) */
function mp3Run(b, o, left) {
  const h = mp3Header(b, o);
  if (!h) return null;
  let p = o;
  for (let i = 0; i < 3; i++) {
    const g = mp3Header(b, p);
    if (!g || g.ver !== h.ver || g.sr !== h.sr) return null;
    p += g.size;
    if (p - o === left) return h;
    if (p - o > left) return null;
  }
  return h;
}

/** the header frame many encoders put first (Xing / Info / VBRI): no sound in it, maybe the encoder's delay and padding */
function mp3InfoFrame(b, o, h) {
  const tag = (p) => (p + 4 <= b.length ? String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]) : "");
  const be32 = (p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
  const side = h.v1 ? (h.mono ? 17 : 32) : h.mono ? 9 : 17;
  for (const x of [o + 4 + side, o + 6 + side]) {
    if (tag(x) !== "Xing" && tag(x) !== "Info") continue;
    const flags = be32(x + 4);
    let p = x + 8, frames = 0;
    if (flags & 1) { frames = be32(p); p += 4; }
    if (flags & 2) p += 4;
    if (flags & 4) p += 100;
    if (flags & 8) p += 4;
    // the LAME tag (also written by ffmpeg): encoder delay and end padding, 12 bits each
    if (p + 24 <= b.length && ["LAME", "Lavf", "Lavc"].includes(tag(p))) {
      const v = (b[p + 21] << 16) | (b[p + 22] << 8) | b[p + 23];
      return { frames, delay: v >> 12, pad: v & 4095 };
    }
    return { frames };
  }
  if (tag(o + 36) === "VBRI") return { frames: be32(o + 50) };
  return null;
}

/**
 * Where every frame of an MP3 file is -> {sr, spf, v1, mono, count, offs, sizes, delay, n, gapless, junk};
 * null when it isn't a plain MP3 (then the browser decodes it whole, as before).
 * Sample 0 is the first sample the encoder was given when it wrote its delay down (a "LAME tag"), else the first
 * sample the decoder puts out; n is the length without the encoder's padding.
 */
export async function indexMp3(file, onProgress) {
  const CH = 4 << 20, W = 4400;                       // read 4 MB at a time; 3 frames are at most 4323 bytes
  let base = 0, buf = new Uint8Array(0);
  const at = async (p) => {                           // buf holds [p, p + W) (or up to the end of the file)
    if (p < base || (p + W > base + buf.length && base + buf.length < file.size)) {
      base = p; buf = await u8(file, p, Math.min(file.size, p + CH));
      onProgress?.(Math.min(1, p / file.size));
    }
    return p - base;
  };
  /** the first place in [p, end) where frames start (three in a row), or -1 */
  const sync = async (p, end) => {
    end = Math.min(end, file.size - 4);
    while (p <= end) {
      await at(p);
      const top = Math.min(end, base + buf.length >= file.size ? file.size : base + buf.length - W);
      for (; p <= top; p++) {
        const o = p - base;
        if (buf[o] === 0xff && (buf[o + 1] & 0xe0) === 0xe0 && mp3Run(buf, o, file.size - p)) return p;
      }
    }
    return -1;
  };
  // ID3v2 tags in front (size is "syncsafe": 7 bits a byte)
  let pos = 0;
  for (let i = 0; i < 8; i++) {
    const o = await at(pos);
    if (buf.length - o < 10 || buf[o] !== 0x49 || buf[o + 1] !== 0x44 || buf[o + 2] !== 0x33) break;
    pos += 10 + (((buf[o + 6] & 0x7f) << 21) | ((buf[o + 7] & 0x7f) << 14) | ((buf[o + 8] & 0x7f) << 7) | (buf[o + 9] & 0x7f)) + (buf[o + 5] & 0x10 ? 10 : 0);
  }
  pos = await sync(pos, pos + 65536);
  if (pos < 0) return null;
  const first = mp3Header(buf, pos - base);
  const info = mp3InfoFrame(buf, pos - base, first);
  if (info) pos += first.size;
  let count = 0, junk = 0;
  let offs = new Float64Array(Math.min(1 << 22, Math.ceil(file.size / Math.max(24, first.size)) + 16)), sizes = new Uint16Array(offs.length);
  while (pos + 4 <= file.size) {
    const o = await at(pos), h = mp3Header(buf, o);
    if (h && h.ver === first.ver && h.sr === first.sr && pos + h.size <= file.size) {
      if (count === offs.length) {
        const a = new Float64Array(count * 2), z = new Uint16Array(count * 2);
        a.set(offs); z.set(sizes); offs = a; sizes = z;
      }
      offs[count] = pos; sizes[count] = h.size; count++;
      pos += h.size;
      continue;
    }
    // no frame here: damage, or a tag at the end. Frames again further on?
    const next = await sync(pos + 1, file.size);
    if (next < 0) break;
    const g = mp3Header(buf, next - base);
    if (g.ver !== first.ver || g.sr !== first.sr) return null;          // another kind of MP3 joined on: decode it whole
    junk += next - pos;
    pos = next;
  }
  onProgress?.(1);
  if (count < 2) return null;
  const spf = first.spf, all = count * spf;
  const gapless = info?.delay != null;
  const delay = gapless ? info.delay + MP3_DECODER_DELAY : 0;
  // the end padding only counts when the file still has the frames its tag says (it wasn't cut or added to)
  const pad = gapless && info.frames === count ? Math.max(0, info.pad - MP3_DECODER_DELAY) : 0;
  const n = Math.max(0, all - delay - pad);
  return { sr: first.sr, spf, v1: first.v1, mono: first.mono, count, offs: offs.subarray(0, count), sizes: sizes.subarray(0, count), delay, n, gapless, junk };
}

/**
 * The frames to decode for samples [s0, s1): from `a` to `b`. The ones before `k0` only warm the decoder up: the two
 * frames before k0 must decode fully (the filter bank carries over from them), and their data can start up to 511
 * bytes back (MPEG-2: 255) in the frames before (the "bit reservoir"); and at least ~2400 samples of warm-up. One
 * frame more than needed at the end, so whatever a decoder does at the very end of a piece stays outside it.
 */
export function mp3Plan(ix, s0, s1) {
  const { spf, delay, count, sizes } = ix;
  const k0 = Math.min(count - 1, Math.max(0, Math.floor((s0 + delay) / spf)));
  const b = Math.min(count - 1, Math.max(k0, Math.ceil((s1 + delay) / spf) - 1) + 1);
  const reservoir = ix.v1 ? 511 : 255, overhead = ix.v1 ? 38 : 23;   // header + CRC + side info, at most
  let a = k0 - 2, bytes = 0;
  while (a > 0 && bytes < reservoir) { a--; bytes += Math.max(0, sizes[a] - overhead); }
  a = Math.min(a - 1, k0 - Math.ceil(2400 / spf));
  return { a: Math.max(0, a), k0, b };
}

const _decCtx = new Map();
function decodeCtx(sr) {
  let c = _decCtx.get(sr);                                                   // decodes at the file's own rate
  if (!c || c.constructor !== OfflineAudioContext) _decCtx.set(sr, (c = new OfflineAudioContext(1, 1, sr)));
  return c;
}

/**
 * Where `ref` (the browser's own reading) and `mine` agree: the shift L with ref[i] == mine[i + L], looked for within
 * +-maxLag on the first stretch with clear sound in it. 0 if there's no such stretch (nothing to go by), null if no
 * shift makes them agree.
 */
export function mp3Lag(ref, mine, maxLag = 2400, W = 4096) {
  const end = Math.min(ref.length, mine.length) - maxLag - W;
  for (let p = maxLag; p <= end; p += W) {
    let peak = 0;
    for (let k = p; k < p + W; k++) peak = Math.max(peak, Math.abs(ref[k]));
    if (peak < 0.02) continue;
    const ok = peak * 0.01;                                              // the right shift matches to ~1e-7
    let best = null, bestErr = Infinity;
    for (let L = -maxLag; L <= maxLag; L++) {
      let err = 0, k = 0;
      for (; k < W; k++) { err = Math.max(err, Math.abs(ref[p + k] - mine[p + k + L])); if (err > bestErr) break; }
      if (k === W && (err < bestErr || Math.abs(L) < Math.abs(best))) { bestErr = err; best = L; }
    }
    return bestErr <= ok ? best : null;
  }
  return 0;
}

export class Mp3Source extends Source {
  static async open(file, onProgress) {
    const ix = await indexMp3(file, onProgress);
    if (!ix || !ix.n) return null;
    try { decodeCtx(ix.sr); } catch { return null; }
    const s = new Mp3Source();
    s.kind = "mp3"; s.mode = "chunks"; s.file = file; s.ix = ix; s.channels = ix.mono ? 1 : 2;
    s.queue = Promise.resolve();
    const fetch = (s0, s1) => { const p = s.queue.then(() => s._decode(s0, s1)); s.queue = p.catch(() => {}); return p; };
    s.init(ix.sr, ix.n, fetch);
    if (!(await s._check())) return null;
    s.init(ix.sr, ix.n, fetch);                                            // the check may have moved sample 0
    return s;
  }

  async _pcm(bytes) { return mixDown(await decodeCtx(this.ix.sr).decodeAudioData(bytes.buffer)); }

  /** decoded samples [s0, s1) */
  async _decode(s0, s1, strict = false) {
    const out = new Float32Array(Math.max(0, s1 - s0));
    const ix = this.ix, lo = Math.max(0, s0), hi = Math.min(ix.n, s1);
    if (hi <= lo) return out;
    const { a, b } = mp3Plan(ix, lo, hi);
    const bytes = await this._bytes(a, b);                           // (a file that can't be read: that error goes up)
    let pcm;
    try { pcm = await this._pcm(bytes); }
    catch (e) {
      if (strict) throw e;
      console.warn(`Couldn't decode ${this.file.name} at ${(lo / ix.sr).toFixed(1)} s`, e);
      return out;
    }
    // a decoder puts out every frame's samples, but browsers differ in what they leave off at the start: line up the END
    const need = (b + 1) * ix.spf - (lo + ix.delay);
    if (strict && pcm.length < need) throw new Error(`a piece came out short (${pcm.length} of ${need} samples)`);
    const start = (b + 1) * ix.spf - pcm.length - ix.delay;            // the sample pcm[0] is
    const p = Math.max(start, s0), q = Math.min(start + pcm.length, s1, ix.n);
    if (q > p) out.set(pcm.subarray(p - start, q - start), p - s0);
    return out;
  }

  /** frames a..b as one piece of an MP3 stream (skipping anything between them that isn't a frame) */
  async _bytes(a, b) {
    const { offs, sizes } = this.ix, from = offs[a];
    const raw = await u8(this.file, from, offs[b] + sizes[b]);
    let whole = true;
    for (let k = a; k < b && whole; k++) whole = offs[k + 1] === offs[k] + sizes[k];
    if (whole) return raw;
    let total = 0;
    for (let k = a; k <= b; k++) total += sizes[k];
    const out = new Uint8Array(total);
    for (let k = a, o = 0; k <= b; k++) { out.set(raw.subarray(offs[k] - from, offs[k] - from + sizes[k]), o); o += sizes[k]; }
    return out;
  }

  /**
   * Before using pieces: (1) the start of the file, decoded the way this browser decodes a whole file (tags and the
   * encoder's Info frame in), sets which sample is sample 0 (browsers differ in taking the encoder's delay off), so
   * nothing moves compared with decoding it whole; (2) two overlapping pieces in the middle, decoded apart, must
   * agree sample for sample. If either fails, the file is decoded whole instead (as before).
   */
  async _check() {
    const ix = this.ix, { sr, spf, count, offs, sizes } = ix;
    try {
      const m = Math.min(count - 1, Math.ceil((sr * 20 + ix.delay) / spf));
      const head = await this._pcm(await u8(this.file, 0, offs[m] + sizes[m]));
      const len = Math.min(head.length, Math.round(sr * 18));
      if (len > 2 * 2400 + 4096) {
        const lag = mp3Lag(head.subarray(0, len), await this._decode(0, len + 2400, true));
        if (lag === null) { console.warn(`MP3 pieces of ${this.file.name} don't match the browser's own reading: decoding it whole`); return false; }
        if (lag) { ix.delay += lag; ix.n = Math.max(1, ix.n - lag); }
      }
      const len2 = Math.round(sr * 2.5), sec = Math.round(sr);
      for (const f of [0.5, 0.2, 0.8]) {
        const t = Math.max(0, Math.min(ix.n - len2 - sec, Math.round(ix.n * f)));
        const ov = Math.min(len2, ix.n - t) - sec;
        if (ov < 4096) return true;                                        // too short to tell: one piece is all there is
        const A = await this._decode(t, t + len2, true), B = await this._decode(t + sec, t + sec + len2, true);
        let diff = 0, peak = 0;
        for (let i = 0; i < ov; i++) { diff = Math.max(diff, Math.abs(A[i + sec] - B[i])); peak = Math.max(peak, Math.abs(B[i])); }
        if (peak < 0.02) continue;                                         // quiet here: look elsewhere
        if (diff > peak * 0.01) { console.warn(`MP3 pieces of ${this.file.name} don't line up in this browser (off by up to ${diff.toFixed(4)}): decoding it whole`); return false; }
        return true;
      }
      return true;                                                         // quiet everywhere we looked
    } catch (e) {
      console.warn(`MP3 pieces of ${this.file.name} can't be decoded in this browser (${e.message || e}): decoding it whole`);
      return false;
    }
  }
}

// ---------------------------------------------------------------- FLAC: frames found by their sample number when needed, decoded a few seconds at a time

const FLAC_CRC8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff; t[i] = c; }
  return t;
})();
const FLAC_RATES = [0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000];
const FLAC_BITS = [0, 8, 12, 0, 16, 20, 24, 32];

/** "fLaC", STREAMINFO and SEEKTABLE -> {sr, ch, bps, total, minBlock, maxBlock, maxFrame, first, info, seek} or null */
export async function parseFlacHeader(file) {
  let base = 0, b = await u8(file, 0, Math.min(file.size, 1 << 16));
  const at = async (o, n) => {                                      // b holds [o, o + n) (or up to the end of the file)
    if (o < base || (o + n > base + b.length && base + b.length < file.size)) { base = o; b = await u8(file, o, Math.min(file.size, o + Math.max(n, 1 << 16))); }
    return o - base;
  };
  let o = 0;
  if (b.length >= 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) o = 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f));
  let k = await at(o, 4);
  if (b.length - k < 4 || tag4(b, k) !== "fLaC") return null;
  o += 4;
  let info = null, infoAt = -1;
  const seek = [];
  for (let n = 0; ; n++) {
    k = await at(o, 4);
    if (n > 1000 || b.length - k < 4) return null;
    const last = b[k] & 0x80, type = b[k] & 0x7f, len = (b[k + 1] << 16) | (b[k + 2] << 8) | b[k + 3];
    if (type === 0 && len >= 34) { k = await at(o + 4, 34); info = b.slice(k, k + 34); infoAt = o + 4; }
    if (type === 3) {
      k = await at(o + 4, len);
      for (let p = k; p + 18 <= k + len && p + 18 <= b.length; p += 18) {
        const hi = be32(b, p), lo = be32(b, p + 4);
        if (hi === 0xffffffff && lo === 0xffffffff) continue;                       // a placeholder
        seek.push({ s: hi * 2 ** 32 + lo, o: be32(b, p + 8) * 2 ** 32 + be32(b, p + 12) });
      }
    }
    o += 4 + len;
    if (last) break;
  }
  if (!info || info.length < 34) return null;
  const sr = (info[10] << 12) | (info[11] << 4) | (info[12] >> 4);
  const ch = ((info[12] >> 1) & 7) + 1, bps = (((info[12] & 1) << 4) | (info[13] >> 4)) + 1;
  const total = (info[13] & 0x0f) * 2 ** 32 + be32(info, 14);
  const minBlock = (info[0] << 8) | info[1], maxBlock = (info[2] << 8) | info[3], maxFrame = (info[7] << 16) | (info[8] << 8) | info[9];
  if (!sr || !maxBlock || o >= file.size) return null;
  const pts = seek.map((p) => ({ s: p.s, o: p.o + o })).filter((p) => p.s < total && p.o < file.size);
  return { sr, ch, bps, total, minBlock, maxBlock, maxFrame, first: o, info, infoAt, seek: pts };
}

/** a frame header at b[o] that fits this stream (checksum right) -> {s (its first sample), n (its samples), len} or null */
export function flacFrameHeader(b, o, hd) {
  if (o < 0 || o + 6 > b.length || b[o] !== 0xff || (b[o + 1] & 0xfe) !== 0xf8) return null;
  const variable = b[o + 1] & 1, bsc = b[o + 2] >> 4, rc = b[o + 2] & 0x0f, cha = b[o + 3] >> 4, ssc = (b[o + 3] >> 1) & 7;
  if (bsc === 0 || rc === 15 || cha > 10 || b[o + 3] & 1 || ssc === 3) return null;
  if ((cha < 8 ? cha + 1 : 2) !== hd.ch || (ssc && FLAC_BITS[ssc] !== hd.bps) || (rc && rc < 12 && FLAC_RATES[rc] !== hd.sr)) return null;
  let p = o + 4, v = b[p++], extra = 0;                             // the frame (or sample) number, coded like UTF-8
  if (v & 0x80) {
    if ((v & 0xe0) === 0xc0) { extra = 1; v &= 0x1f; }
    else if ((v & 0xf0) === 0xe0) { extra = 2; v &= 0x0f; }
    else if ((v & 0xf8) === 0xf0) { extra = 3; v &= 0x07; }
    else if ((v & 0xfc) === 0xf8) { extra = 4; v &= 0x03; }
    else if ((v & 0xfe) === 0xfc) { extra = 5; v &= 0x01; }
    else if (v === 0xfe) { extra = 6; v = 0; }
    else return null;
  }
  const more = extra + (bsc === 6 ? 1 : bsc === 7 ? 2 : 0) + (rc === 12 ? 1 : rc === 13 || rc === 14 ? 2 : 0);
  if (p + more >= b.length) return null;                            // (the header runs past what's here)
  for (let i = 0; i < extra; i++) { const c = b[p++]; if ((c & 0xc0) !== 0x80) return null; v = v * 64 + (c & 0x3f); }
  let n = bsc === 1 ? 192 : bsc <= 5 ? 576 << (bsc - 2) : bsc >= 8 ? 256 << (bsc - 8) : 0;
  if (bsc === 6) n = b[p++] + 1;
  else if (bsc === 7) { n = ((b[p] << 8) | b[p + 1]) + 1; p += 2; }
  if (rc === 12) p += 1;
  else if (rc === 13 || rc === 14) p += 2;
  let crc = 0;
  for (let i = o; i < p; i++) crc = FLAC_CRC8[crc ^ b[i]];
  if (crc !== b[p] || n > hd.maxBlock) return null;
  const s = variable ? v : v * hd.maxBlock;                        // a fixed block size counts frames
  if (s >= hd.total) return null;
  return { s, n: Math.min(n, hd.total - s), len: p + 1 - o };
}

export class FlacSource extends Source {
  static async open(file) {
    const hd = await parseFlacHeader(file);
    if (!hd || !hd.total) return null;
    try { decodeCtx(hd.sr); } catch { return null; }
    const s = new FlacSource();
    s.kind = "flac"; s.mode = "chunks"; s.file = file; s.hd = hd; s.channels = hd.ch;
    s.known = [];                                                    // frame starts found so far, by sample: [{s, o}]
    for (const p of [{ s: 0, o: hd.first }, ...hd.seek]) s._learn(p);
    s.queue = Promise.resolve();
    s.init(hd.sr, hd.total, (s0, s1) => { const p = s.queue.then(() => s._decode(s0, s1)); s.queue = p.catch(() => {}); return p; });
    return (await s._check()) ? s : null;
  }

  _learn(f) {
    const K = this.known;
    let lo = 0, hi = K.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (K[m].s < f.s) lo = m + 1; else hi = m; }
    if (K[lo]?.s === f.s) return;
    if (K.length < 400000) K.splice(lo, 0, { s: f.s, o: f.o });
  }

  /** the frame that holds sample t: {s, n, o, end} (end = where the next frame starts) */
  async _frameAt(t) {
    const hd = this.hd, K = this.known, size = this.file.size;
    let i = 0, j = K.length;
    while (i < j) { const m = (i + j) >> 1; if (K[m].s <= t) i = m + 1; else j = m; }
    let lo = K[i - 1], hi = K[i] || { s: hd.total, o: size };
    // far apart: guess where t is from the bytes per sample between the two, look for a frame there, narrow down
    const win = Math.min(4 << 20, Math.max(1 << 16, 2 * hd.maxFrame + 1024));
    for (let tries = 0; hi.o - lo.o > 4 * win && tries < 40; tries++) {
      const p = Math.round(lo.o + ((hi.o - lo.o) * (t - lo.s)) / Math.max(1, hi.s - lo.s) - win / 2);
      const q = Math.max(lo.o + 1, Math.min(hi.o - win, p));
      const buf = await u8(this.file, q, Math.min(size, q + win));
      let f = null;
      for (let k = 0; k + 6 <= buf.length && !f; k++) {
        if (buf[k] !== 0xff) continue;
        const g = flacFrameHeader(buf, k, hd);
        if (!g || g.s <= lo.s || g.s >= hi.s) continue;
        // only if the next frame follows it (a frame's data can look like a header now and then)
        if (g.s + g.n >= hd.total) { f = { s: g.s, o: q + k }; break; }
        for (let m = k + g.len; m + 6 <= buf.length; m++) {
          if (buf[m] !== 0xff) continue;
          const h2 = flacFrameHeader(buf, m, hd);
          if (h2 && h2.s === g.s + g.n) { f = { s: g.s, o: q + k }; break; }
        }
      }
      if (!f) break;
      this._learn(f);
      if (f.s <= t) lo = f; else hi = f;
    }
    // then frame after frame from lo (each must start where the one before ends, sample-wise)
    const R = Math.max(win, 1 << 20);
    let base = -1, buf = null;
    const view = async (o, need) => {                                // buf holds [o, o + need) (or up to the end of the file)
      if (base < 0 || o < base || (o + need > base + buf.length && base + buf.length < size)) { base = o; buf = await u8(this.file, o, Math.min(size, o + Math.max(R, need))); }
      return o - base;
    };
    let at = lo.o, lastKept = lo.s;
    const k0 = await view(at, 64);
    let cur = flacFrameHeader(buf, k0, hd);
    if (!cur || cur.s !== lo.s) {
      const x = K.findIndex((p) => p.s === lo.s && p.o === lo.o);
      if (x > 0) { K.splice(x, 1); return this._frameAt(t); }      // a wrong point in the file's seek table: go without it
      throw new Error(`no FLAC frame at byte ${at}`);
    }
    for (;;) {
      const next = cur.s + cur.n;
      if (next >= hd.total) return { s: cur.s, n: cur.n, o: at, end: size };
      let found = -1, nh = null;
      for (let span = Math.max(1 << 16, hd.maxFrame + 64); ; span *= 4) {
        const k = await view(at, span), stop = Math.min(buf.length - 6, k + span);
        for (let q = k + cur.len; q <= stop && found < 0; q++) {
          if (buf[q] !== 0xff) continue;
          const g = flacFrameHeader(buf, q, hd);
          if (g && g.s === next) { found = base + q; nh = g; }
        }
        if (found >= 0 || base + buf.length >= size || span >= 16 << 20) break;    // (a frame longer than STREAMINFO said: look further)
      }
      if (found < 0) throw new Error(`no FLAC frame after sample ${cur.s}`);
      // (remembered about twice a second, and where this ends: files with tiny frames have millions)
      if (t < next || next - lastKept >= hd.sr / 2) { this._learn({ s: next, o: found }); lastKept = next; }
      if (t < next) return { s: cur.s, n: cur.n, o: at, end: found };
      at = found; cur = nh;
    }
  }

  /** a stream of just these frames: "fLaC" + this file's STREAMINFO saying how many samples they hold */
  _wrap(bytes, samples) {
    const head = new Uint8Array(4 + 4 + 34), info = this.hd.info.slice();
    head.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
    info[13] = (info[13] & 0xf0) | (Math.floor(samples / 2 ** 32) & 0x0f);
    info.set([(samples >>> 24) & 255, (samples >>> 16) & 255, (samples >>> 8) & 255, samples & 255], 14);
    info.fill(0, 18, 34);                                              // no MD5 (it's for the whole file)
    head.set(info, 8);
    const out = new Uint8Array(head.length + bytes.length);
    out.set(head); out.set(bytes, head.length);
    return out;
  }

  async _decode(s0, s1, strict = false) {
    const out = new Float32Array(Math.max(0, s1 - s0));
    const lo = Math.max(0, s0), hi = Math.min(this.n, s1);
    if (hi <= lo) return out;
    let pcm, A, B;
    try {
      A = await this._frameAt(lo); B = await this._frameAt(hi - 1);
      const want = B.s + B.n - A.s;
      pcm = mixDown(await decodeCtx(this.hd.sr).decodeAudioData(this._wrap(await u8(this.file, A.o, B.end), want).buffer));
      if (strict && pcm.length !== want) throw new Error(`a piece came out ${pcm.length} samples long instead of ${want}`);
    } catch (e) {
      if (strict || e.fileGone) throw e;                                // (a file that can't be read isn't damage: no silence kept for it)
      console.warn(`Couldn't decode ${this.file.name} at ${(lo / this.sr).toFixed(1)} s`, e);
      return out;
    }
    const p = Math.max(A.s, s0), q = Math.min(A.s + pcm.length, s1, this.n);   // FLAC has no delay: the first sample is A.s
    if (q > p) out.set(pcm.subarray(p - A.s, q - A.s), p - s0);
    return out;
  }

  /** the start as this browser decodes the file itself, and two overlapping pieces in the middle, must agree exactly */
  async _check() {
    const { sr } = this.hd;
    try {
      const len = Math.min(this.n, Math.round(sr * 8));
      const H = await this._frameAt(len - 1);
      const head = mixDown(await decodeCtx(sr).decodeAudioData(this._wrapHead(await u8(this.file, 0, H.end), H.s + H.n).buffer));
      const mine = await this._decode(0, len, true);
      let d = 0;
      for (let i = 0; i < len; i++) d = Math.max(d, Math.abs((head[i] ?? 9) - mine[i]));
      if (d > 1e-6) { console.warn(`FLAC pieces of ${this.file.name} don't match the browser's own reading: decoding it whole`); return false; }
      const len2 = Math.round(sr * 2.5), sec = Math.round(sr);
      const t = Math.max(0, Math.min(this.n - len2 - sec, Math.round(this.n / 2)));
      const ov = Math.min(len2, this.n - t) - sec;
      if (ov < 4096) return true;
      const A = await this._decode(t, t + len2, true), B = await this._decode(t + sec, t + sec + len2, true);
      for (let i = 0; i < ov; i++) if (Math.abs(A[i + sec] - B[i]) > 1e-6) { console.warn(`FLAC pieces of ${this.file.name} don't line up: decoding it whole`); return false; }
      return true;
    } catch (e) {
      console.warn(`FLAC pieces of ${this.file.name} can't be decoded in this browser (${e.message || e}): decoding it whole`);
      return false;
    }
  }

  /** the file's start as it is (all its metadata), STREAMINFO saying it's only this long (so nothing makes room for the rest) */
  _wrapHead(whole, samples) {
    const out = whole.slice(), o = this.hd.infoAt;
    if (o < 0 || o + 34 > out.length) return out;
    out[o + 13] = (out[o + 13] & 0xf0) | (Math.floor(samples / 2 ** 32) & 0x0f);
    out.set([(samples >>> 24) & 255, (samples >>> 16) & 255, (samples >>> 8) & 255, samples & 255], o + 14);
    out.fill(0, o + 18, o + 34);
    return out;
  }
}

/** anything else the browser can decode (ogg, opus, ...): decoded once, kept as 16-bit mono */
export class DecodedSource extends Source {
  static async open(file, onProgress) {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    onProgress?.(0.1);
    const ab = await ctx.decodeAudioData(await file.arrayBuffer());
    ctx.close();
    onProgress?.(0.8);
    const mono = mixDown(ab);
    const pcm = new Int16Array(mono.length);
    for (let i = 0; i < mono.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(mono[i] * 32767)));
    const s = new DecodedSource();
    s.kind = "decoded"; s.file = file; s.channels = ab.numberOfChannels;
    s.init(ab.sampleRate, pcm.length, async (s0, s1) => {
      const out = new Float32Array(Math.max(0, s1 - s0));
      const a = Math.max(0, s0), b = Math.min(pcm.length, s1);
      for (let i = a; i < b; i++) out[i - s0] = pcm[i] / 32768;
      return out;
    });
    return s;
  }
}

/** sample x at positions p0 + k*step (k = 0..n-1), linear interpolation */
function interp(x, p0, step, n) {
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const p = p0 + k * step, i = Math.floor(p), f = p - i;
    out[k] = (x[i] || 0) * (1 - f) + (x[i + 1] || 0) * f;
  }
  return out;
}

/**
 * The takes of one recording heard as one: each part [{src, offset}] plays from its place on the episode's clock
 * (seconds), silence in between. Offsets are read each time, so moving a take needs only refresh().
 */
export class PartsSource {
  constructor(parts) {
    this.parts = parts;
    this.kind = "takes"; this.mode = null;
    const srs = parts.map((p) => p.src.sr);
    this.sr = srs.sort((a, b) => srs.filter((x) => x === b).length - srs.filter((x) => x === a).length)[0] || 48000;
    this.channels = 1;
    this.refresh();
  }
  /** after a take moved: where the recording ends now */
  refresh() {
    const end = Math.max(0.001, ...this.parts.map((p) => p.offset + p.src.duration));
    this.n = Math.ceil(end * this.sr);
    this.duration = this.n / this.sr;
  }
  async _read(s0, s1, raw) {
    const out = new Float32Array(Math.max(0, s1 - s0));
    if (!out.length) return out;
    await Promise.all(this.parts.map(async (p) => {
      const ps = p.src, k = ps.sr / this.sr;
      const a = Math.round(p.offset * this.sr), b = a + Math.round(ps.duration * this.sr);
      const lo = Math.max(s0, a), hi = Math.min(s1, b);
      if (hi <= lo) return;
      let pcm;
      if (ps.sr === this.sr) pcm = await (raw ? ps.readRaw(lo - a, hi - a) : ps.readSamples(lo - a, hi - a));
      else {
        const q0 = Math.floor((lo - a) * k) - 1;
        pcm = interp(await ps.readSamples(q0, Math.ceil((hi - a) * k) + 2), (lo - a) * k - q0, k, hi - lo);
      }
      out.set(pcm.length > hi - lo ? pcm.subarray(0, hi - lo) : pcm, lo - s0);
    }));
    return out;
  }
  readSamples(s0, s1) { return this._read(Math.round(s0), Math.round(s1), false); }
  read(t0, t1) { return this.readSamples(Math.round(t0 * this.sr), Math.round(t1 * this.sr)); }
  readRaw(s0, s1) { return this._read(s0, s1, true); }
}

/** best way to read this file's audio */
export async function openAudio(file, { mp4 = null, onProgress } = {}) {
  const e = EXT(file.name);
  if (["wav", "wave", "bwf", "aif", "aiff", "aifc", "caf"].includes(e) || /^audio\/(x-)?(wav|wave|aiff|caf)$/.test(file.type)) {
    const w = await WavSource.open(file);
    if (w) return w;
  }
  if (["mp4", "mov", "m4v", "m4a", "aac", "3gp"].includes(e) && e !== "aac") {
    try {
      const m = await Mp4AudioSource.open(file, mp4);
      if (m) return m;
    } catch (err) { console.warn("mp4 audio demux failed", err); }
  }
  if (e === "mp3" || file.type === "audio/mpeg" || file.type === "audio/mp3") {
    try {
      const m = await Mp3Source.open(file, onProgress);
      if (m) return m;
    } catch (err) { console.warn("mp3 index failed", err); }
  }
  if (e === "flac" || file.type === "audio/flac" || file.type === "audio/x-flac") {
    try {
      const m = await FlacSource.open(file);
      if (m) return m;
    } catch (err) { console.warn("flac index failed", err); }
  }
  if (file.size > 900 * 1024 * 1024) throw new Error(`Can't read the sound of ${file.name} in the browser (too big to decode in one go). Add the separate audio file (.wav) instead.`);
  return DecodedSource.open(file, onProgress);
}

// ---------------------------------------------------------------- peaks + loudness envelope

export const PEAK_BASE = 64;           // samples per peak at the finest stored level
export const ENV_HOP = 0.01;           // loudness envelope: one value per 10 ms

/**
 * One pass over the whole source -> {sr, n, levels:[{spp, mn:Int16Array, mx:Int16Array}], env:Float32Array}
 */
export async function buildPeaks(src, onProgress, isCancelled) {
  const { sr, n } = src;
  const nb = Math.ceil(n / PEAK_BASE);
  const mn = new Int16Array(nb), mx = new Int16Array(nb);
  const envN = Math.ceil(n / (sr * ENV_HOP));
  const env = new Float32Array(envN);
  const envLen = sr * ENV_HOP;
  const CH = PEAK_BASE * 8192;                       // ~12 s at 44.1 kHz
  for (let s0 = 0; s0 < n; s0 += CH) {
    if (isCancelled?.()) throw new Error("cancelled");
    const s1 = Math.min(n, s0 + CH);
    const pcm = await src.readRaw(s0, s1);
    for (let i = 0, b = s0 / PEAK_BASE; i < pcm.length; i += PEAK_BASE, b++) {
      let lo = 1, hi = -1;
      const e = Math.min(pcm.length, i + PEAK_BASE);
      for (let k = i; k < e; k++) { const v = pcm[k]; if (v < lo) lo = v; if (v > hi) hi = v; }
      mn[b] = Math.max(-32767, Math.round(lo * 32767)); mx[b] = Math.min(32767, Math.round(hi * 32767));
    }
    // RMS per 10 ms frame (frames can straddle chunk edges: accumulate sums)
    for (let i = 0; i < pcm.length; i++) {
      const f = Math.min(envN - 1, Math.floor((s0 + i) / envLen));
      env[f] += pcm[i] * pcm[i];
    }
    onProgress?.(s1 / n);
    await new Promise((r) => setTimeout(r, 0));
  }
  for (let f = 0; f < envN; f++) {
    const a = Math.round(f * envLen), b = Math.min(n, Math.round((f + 1) * envLen));
    env[f] = Math.sqrt(env[f] / Math.max(1, b - a));
  }
  return { sr, n, levels: peakLevels(mn, mx), env };
}

/** the finest min/max level plus coarser ones (4x each) down to ~2000 values */
function peakLevels(mn, mx) {
  const levels = [{ spp: PEAK_BASE, mn, mx }];
  while (levels[levels.length - 1].mn.length > 2000) {
    const p = levels[levels.length - 1];
    const m = Math.ceil(p.mn.length / 4);
    const a = new Int16Array(m), b = new Int16Array(m);
    for (let i = 0; i < m; i++) {
      let lo = 32767, hi = -32767;
      for (let k = i * 4; k < Math.min(p.mn.length, i * 4 + 4); k++) { if (p.mn[k] < lo) lo = p.mn[k]; if (p.mx[k] > hi) hi = p.mx[k]; }
      a[i] = lo; b[i] = hi;
    }
    levels.push({ spp: p.spp * 4, mn: a, mx: b });
  }
  return levels;
}

/**
 * The waveform of a recording made of takes, from each take's own waveform: parts [{pk, offset}] on a clock of n
 * samples at sr (silence between the takes). Nothing is read again when a take moves.
 */
export function composePeaks(parts, sr, n) {
  const nb = Math.ceil(n / PEAK_BASE);
  const mn = new Int16Array(nb), mx = new Int16Array(nb);
  const envN = Math.ceil(n / (sr * ENV_HOP)), env = new Float32Array(envN);
  for (const { pk, offset } of parts) {
    if (!pk) continue;
    const L0 = pk.levels[0], k = sr / pk.sr, base = offset * sr;
    for (let j = 0; j < L0.mn.length; j++) {
      // the bins this one covers (more than one when the take was recorded at a lower sample rate)
      const i0 = Math.floor((base + j * PEAK_BASE * k) / PEAK_BASE);
      const i1 = Math.max(i0, Math.ceil((base + (j + 1) * PEAK_BASE * k) / PEAK_BASE) - 1);
      for (let i = Math.max(0, i0); i <= Math.min(nb - 1, i1); i++) {
        if (L0.mn[j] < mn[i]) mn[i] = L0.mn[j];
        if (L0.mx[j] > mx[i]) mx[i] = L0.mx[j];
      }
    }
    const f0 = Math.round(offset / ENV_HOP);
    for (let f = 0; f < pk.env.length; f++) { const g = f + f0; if (g >= 0 && g < envN && pk.env[f] > env[g]) env[g] = pk.env[f]; }
  }
  return { sr, n, levels: peakLevels(mn, mx), env };
}

/** only the loudness (10 ms RMS), in one pass: a camera's own sound, to line it up with the mics */
export async function buildEnv(src, onProgress, isCancelled) {
  const { sr, n } = src;
  const envLen = sr * ENV_HOP, envN = Math.max(1, Math.ceil(n / envLen));
  const env = new Float32Array(envN);
  const CH = Math.round(sr * 12);
  for (let s0 = 0; s0 < n; s0 += CH) {
    if (isCancelled?.()) throw new Error("cancelled");
    const s1 = Math.min(n, s0 + CH);
    const pcm = await src.readRaw(s0, s1);
    for (let i = 0; i < pcm.length; i++) env[Math.min(envN - 1, Math.floor((s0 + i) / envLen))] += pcm[i] * pcm[i];
    onProgress?.(s1 / n);
    await new Promise((r) => setTimeout(r, 0));
  }
  for (let f = 0; f < envN; f++) {
    const a = Math.round(f * envLen), b = Math.min(n, Math.round((f + 1) * envLen));
    env[f] = Math.sqrt(env[f] / Math.max(1, b - a));
  }
  return env;
}

/** min/max of the peaks for samples [s0, s1) (values -1..1), using the coarsest level that's still fine enough */
export function peakRange(pk, s0, s1, spp) {
  let L = pk.levels[0];
  for (const l of pk.levels) if (l.spp <= spp) L = l;
  const i0 = Math.max(0, Math.floor(s0 / L.spp)), i1 = Math.min(L.mn.length, Math.ceil(s1 / L.spp));
  let lo = 0, hi = 0;
  for (let i = i0; i < i1; i++) { if (L.mn[i] < lo) lo = L.mn[i]; if (L.mx[i] > hi) hi = L.mx[i]; }
  return [lo / 32767, hi / 32767];
}

// ---------------------------------------------------------------- video info

export function videoMeta(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    v.preload = "metadata"; v.muted = true;
    const url = URL.createObjectURL(file);
    const done = (ok) => { const r = ok ? { duration: v.duration, width: v.videoWidth, height: v.videoHeight, url } : { error: true, url }; v.removeAttribute("src"); v.load(); resolve(r); };
    v.onloadedmetadata = () => done(true);
    v.onerror = () => done(false);
    v.src = url;
    setTimeout(() => done(Number.isFinite(v.duration)), 15000);
  });
}
