// Media files -> audio sources you can read sample-accurately without loading whole files into memory.
//   WAV   : read straight from the file (random access, any length)
//   MP4/MOV/M4A (AAC): demuxed here, decoded on demand with WebCodecs (or the browser's AAC decoder via ADTS)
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

// ---------------------------------------------------------------- WAV

async function u8(file, a, b) { return new Uint8Array(await file.slice(a, b).arrayBuffer()); }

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
  if (![1, 3].includes(fmt.format) || ![8, 16, 24, 32].includes(fmt.bits) || (fmt.format === 3 && fmt.bits !== 32)) {
    return { unsupported: `WAV format ${fmt.format}/${fmt.bits}-bit` };
  }
  return { ...fmt, dataOff, frames: Math.floor(dataSize / fmt.align) };
}

function convertPCM(bytes, h, frames) {
  const out = new Float32Array(frames);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { ch, bits, format, align } = h, bps = bits / 8, inv = 1 / ch;
  for (let i = 0; i < frames; i++) {
    let s = 0;
    const base = i * align;
    for (let c = 0; c < ch; c++) {
      const o = base + c * bps;
      if (bits === 16) s += dv.getInt16(o, true) / 32768;
      else if (bits === 24) { let v = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16); if (v & 0x800000) v |= ~0xffffff; s += v / 8388608; }
      else if (bits === 32) s += format === 3 ? dv.getFloat32(o, true) : dv.getInt32(o, true) / 2147483648;
      else s += (bytes[o] - 128) / 128;
    }
    out[i] = s * inv;
  }
  return out;
}

export class WavSource extends Source {
  static async open(file) {
    const h = await parseWavHeader(file);
    if (!h || h.unsupported) return null;
    const s = new WavSource();
    s.kind = "wav"; s.file = file; s.h = h; s.channels = h.ch;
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

/** anything else the browser can decode (mp3, flac, ogg, ...): decoded once, kept as 16-bit mono */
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
  if (e === "wav" || e === "wave" || e === "bwf" || file.type === "audio/wav" || file.type === "audio/x-wav") {
    const w = await WavSource.open(file);
    if (w) return w;
  }
  if (["mp4", "mov", "m4v", "m4a", "aac", "3gp"].includes(e) && e !== "aac") {
    try {
      const m = await Mp4AudioSource.open(file, mp4);
      if (m) return m;
    } catch (err) { console.warn("mp4 audio demux failed", err); }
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
