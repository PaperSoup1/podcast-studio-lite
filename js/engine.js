// Playback. At 1x the sound is built from the files sample-by-sample with Web Audio, so a cut sounds exactly
// like it will in the final (short crossfade at every join, mic mutes applied, nothing skipped late).
// Faster speeds use the browser's own players (pitch kept) and jump over cuts - fine for skimming.
import { Emitter, clamp, dbToGain, lowerBound } from "./util.js";
import { readFiltered, applyCurve } from "./voice.js";

const LOOKAHEAD = 0.9;      // seconds of sound queued ahead
const LEAD = 0.1;           // delay before the first sound (time to read the first chunk)
const MUTE_RAMP = 0.008;

export class Engine extends Emitter {
  constructor() {
    super();
    this.ctx = null;
    this.tracks = [];               // {id, src, url, gainDb, mute, solo, offset, node, meter, el, parts?}
    this.duration = 0;
    this.mode = "edit";
    this.segments = [[0, 0]];
    this.rate = 1;
    this.mutes = [];                // edit.mutes (sorted)
    this.xfFor = () => 0.01;        // crossfade (s) for the join between raw a and raw b
    this._raw = 0;
    this.playing = false;
    this.preview = null;            // {tag} while playing an explicit list of pieces
    this.gen = 0;
  }

  ensureCtx(sr) {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    try { this.ctx = new AC({ sampleRate: sr || 48000, latencyHint: "interactive" }); }
    catch { this.ctx = new AC(); }
    this.master = this.ctx.createGain();
    // a limiter on the output: the automatic volume can raise a quiet mic a lot, and loud moments must not clip
    this.limiter = this.ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1.5; this.limiter.knee.value = 0; this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002; this.limiter.release.value = 0.12;
    this.master.connect(this.limiter);
    this.limiter.connect(this.ctx.destination);
    for (const t of this.tracks) this._wire(t);
    return this.ctx;
  }

  _wire(t) {
    if (!this.ctx || t.node) return;
    t.node = this.ctx.createGain();
    t.meter = this.ctx.createAnalyser();
    t.meter.fftSize = 1024;
    t.node.connect(t.meter);
    t.meter.connect(this.master);
    // fast playback (media elements) goes through the same volume and limiter, so a boosted mic stays boosted
    for (const p of players(t)) {
      if (p.wired) continue;
      try { p.node = this.ctx.createMediaElementSource(p.el); p.node.connect(t.node); p.wired = true; } catch (e) { console.warn("media element", e); }
    }
    this.applyGains();
  }

  setTracks(list) {
    this.tracks = list;
    if (this.ctx) for (const t of list) this._wire(t);
    this.applyGains();
  }

  /** live volume / mute / solo */
  applyGains() {
    const anySolo = this.tracks.some((t) => t.solo);
    for (const t of this.tracks) {
      const g = t.mute || (anySolo && !t.solo) ? 0 : dbToGain(t.gainDb || 0);
      if (t.node && this.ctx) t.node.gain.setTargetAtTime(g, this.ctx.currentTime, 0.01);
      for (const p of players(t)) p.el.volume = p.wired ? (g > 0 ? 1 : 0) : clamp(g, 0, 1);
    }
  }

  setPlan({ mode, segments, duration, mutes, xfFor }) {
    const restart = this.playing && !this.preview;
    const at = restart ? this.rawNow() : null;
    if (mode) this.mode = mode;
    if (segments) this.segments = segments;
    if (duration !== undefined) this.duration = duration;
    if (mutes) this.mutes = mutes;
    if (xfFor) this.xfFor = xfFor;
    if (restart) this.play(at);
  }

  // ------------------------------------------------------------ position

  audibleCtxTime() {
    const c = this.ctx;
    if (!c) return 0;
    if (c.getOutputTimestamp) {
      const ts = c.getOutputTimestamp();
      if (ts.contextTime > 0 && ts.performanceTime > 0) return ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    }
    return c.currentTime - (c.outputLatency || 0) - (c.baseLatency || 0);
  }

  rawNow() {
    if (!this.playing) return this._raw;
    if (this.fast) {
      const t = this.fast.clock();
      return t === null ? this._raw : t;
    }
    const t = this.audibleCtxTime();
    const m = this.map;
    if (!m.length || t < m[0].ctxA) return this.startRaw;
    const i = Math.max(0, lowerBound(m, (x) => x.ctxA > t) - 1);
    const e = m[i];
    return Math.min(e.rawA + (t - e.ctxA), e.rawB);
  }

  /** index of the piece being heard (preview / plan) */
  pieceNow() {
    if (!this.playing || this.fast) return -1;
    const t = this.audibleCtxTime(), m = this.map;
    const i = Math.max(0, lowerBound(m, (x) => x.ctxA > t) - 1);
    return m[i]?.piece ?? 0;
  }

  /** the next join coming up: {from: raw where the current piece ends, to: raw where the next starts} */
  nextJoin() {
    if (!this.playing || !this.pieces) return null;
    const p = this.pieceNow();
    if (p < 0 || p + 1 >= this.pieces.length) return null;
    return { from: this.pieces[p][1], to: this.pieces[p + 1][0], piece: p + 1 };
  }

  /** what to play from raw t in the current mode */
  planFrom(t) {
    if (this.mode === "original") return [[clamp(t, 0, this.duration), this.duration]];
    const s = this.segments;
    let i = lowerBound(s, (x) => x[1] > t + 1e-6);
    const out = [];
    for (; i < s.length; i++) out.push([Math.max(s[i][0], t), s[i][1]]);
    return out.filter((p) => p[1] - p[0] > 0.002);
  }

  // ------------------------------------------------------------ transport

  async play(fromRaw = this._raw, opts = {}) {
    this.ensureCtx(this.tracks[0]?.src?.sr);
    if (this.ctx.state === "suspended") await this.ctx.resume();
    this._stopAll();
    const pieces = opts.pieces || this.planFrom(fromRaw);
    if (!pieces.length) { this._raw = this.mode === "edit" && this.segments.length ? this.segments[this.segments.length - 1][1] : this.duration; this.emit("ended"); return; }
    this.preview = opts.pieces ? { tag: opts.tag || "preview", loop: !!opts.loop, pieces: opts.pieces, onEnd: opts.onEnd } : null;
    this.startRaw = pieces[0][0];
    this._raw = this.startRaw;
    this.pieces = pieces;
    this.playing = true;
    if (this.rate !== 1 && !this.preview) this._startFast(pieces[0][0]);
    else this._startPrecise(pieces);
    this.emit("state", { playing: true, raw: this.startRaw, preview: this.preview?.tag || null });
  }

  pause() {
    if (!this.playing) return;
    const raw = this.rawNow();
    this._stopAll();
    this._raw = raw;
    this.emit("state", { playing: false, raw });
  }

  seek(raw) {
    raw = clamp(raw, 0, this.duration);
    if (this.playing && !this.preview) this.play(raw);
    else { if (this.playing) this._stopAll(); this._raw = raw; this.emit("seek", raw); }
  }

  setRate(r) {
    if (r === this.rate) return;
    const wasPlaying = this.playing && !this.preview, at = this.rawNow();
    this.rate = r;
    if (wasPlaying) this.play(at);
  }

  _stopAll() {
    this.gen++;
    this.playing = false;
    clearInterval(this.timer); this.timer = null;
    for (const s of this.srcNodes || []) { try { s.stop(); } catch { /* not started */ } s.disconnect?.(); }
    this.srcNodes = [];
    this.map = [];
    if (this.fast) { this.fast.stop(); this.fast = null; }
    this.preview = null;
  }

  // ------------------------------------------------------------ precise (Web Audio) playback

  _startPrecise(pieces) {
    const ctx = this.ctx, sr = ctx.sampleRate;
    this.sr = sr;
    this.map = [];
    this.srcNodes = [];
    this.pi = 0;
    this.pos = Math.round(pieces[0][0] * sr);         // raw position (in output-rate samples) inside the current piece
    this.outS = Math.ceil((ctx.currentTime + LEAD) * sr);  // ctx sample where the next chunk starts
    this.firstChunk = true;
    const gen = this.gen;
    const pump = () => { if (gen === this.gen) this._pump(gen); };
    this.timer = setInterval(pump, 30);
    pump();
  }

  async _pump(gen) {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const sr = this.sr;
      while (gen === this.gen && this.pi < this.pieces.length) {
        if (this.outS / sr - this.ctx.currentTime > LOOKAHEAD) break;
        const [pa, pb] = this.pieces[this.pi];
        const pbS = Math.round(pb * sr);
        const chunk = this.firstChunk ? Math.round(0.2 * sr) : Math.round(0.5 * sr);
        const a = this.pos, b = Math.min(pbS, a + chunk);
        const pieceStart = a === Math.round(pa * sr), pieceEnd = b >= pbS;
        const prev = this.pieces[this.pi - 1], next = this.pieces[this.pi + 1];
        const joinIn = pieceStart && prev && Math.abs(prev[1] - pa) > 0.002;
        const joinOut = pieceEnd && next && Math.abs(next[0] - pb) > 0.002;
        const xin = joinIn ? Math.round((this.xfFor(prev[1], pa) * sr) / 2) : 0;
        const xout = joinOut ? Math.round((this.xfFor(pb, next[0]) * sr) / 2) : 0;
        const edgeIn = pieceStart && !joinIn ? Math.round(0.004 * sr) : 0;      // tiny fade where sound starts from nothing
        const edgeOut = pieceEnd && !joinOut ? Math.round(0.004 * sr) : 0;
        const when = (this.outS - xin) / sr;
        const startedLate = when < this.ctx.currentTime;
        await this._scheduleChunk(gen, a - xin, b + xout, when, { xin, xout, edgeIn, edgeOut });
        if (gen !== this.gen) return;
        if (startedLate) this.emit("glitch", { at: a / sr });
        this.map.push({ ctxA: this.outS / sr, ctxB: (this.outS + (b - a)) / sr, rawA: a / sr, rawB: b / sr, piece: this.pi });
        this.outS += b - a;
        this.firstChunk = false;
        if (pieceEnd) { this.pi++; if (this.pi < this.pieces.length) this.pos = Math.round(this.pieces[this.pi][0] * sr); }
        else this.pos = b;
      }
      if (gen === this.gen && this.pi >= this.pieces.length && this.ctx.currentTime > this.outS / sr + 0.03) this._ended();
    } catch (e) {
      console.error("playback", e);
      if (gen === this.gen) { this.emit("error", e); this.pause(); }
    } finally {
      this.pumping = false;
    }
  }

  /** read every track for raw samples [a,b) (output-rate sample units) and schedule them at ctx time `when` */
  async _scheduleChunk(gen, a, b, when, f) {
    const sr = this.sr, n = b - a;
    if (n <= 0) return;
    const audible = this.tracks.filter((t) => t.src);
    const bufs = await Promise.all(audible.map(async (t) => {
      const off = (t.offset || 0) * sr;
      const s0 = a - off, s1 = b - off;
      let pcm;
      if (t.src.sr === sr) pcm = await readVoice(t, Math.round(s0), Math.round(s0) + n);
      else pcm = interp(await readVoice(t, Math.floor((s0 * t.src.sr) / sr) - 1, Math.ceil((s1 * t.src.sr) / sr) + 2), (s0 * t.src.sr) / sr - (Math.floor((s0 * t.src.sr) / sr) - 1), t.src.sr / sr, n);
      return { t, pcm };
    }));
    if (gen !== this.gen) return;
    for (const { t, pcm } of bufs) {
      applyMutes(pcm, this.mutes, t.id, a / sr, sr);
      if (t.curve) applyCurve(pcm, t.curve, a / sr, sr);
      fade(pcm, f.xin * 2, f.xout * 2, f.edgeIn, f.edgeOut);
      const buf = this.ctx.createBuffer(1, n, sr);
      buf.copyToChannel(pcm, 0);
      const node = this.ctx.createBufferSource();
      node.buffer = buf;
      node.connect(t.node);
      const now = this.ctx.currentTime;
      if (when >= now) node.start(when);
      else if (now - when < n / sr) node.start(now, now - when);
      else continue;
      this.srcNodes.push(node);
      node.onended = () => { const i = this.srcNodes.indexOf(node); if (i >= 0) this.srcNodes.splice(i, 1); node.disconnect(); };
    }
  }

  _ended() {
    const pv = this.preview;
    const endRaw = this.pieces[this.pieces.length - 1][1];
    if (pv?.loop) { this.play(pv.pieces[0][0], { pieces: pv.pieces, loop: true, tag: pv.tag, onEnd: pv.onEnd }); return; }
    this._stopAll();
    this._raw = pv ? pv.pieces[0][0] : endRaw;
    this.emit("state", { playing: false, raw: this._raw, ended: true });
    this.emit("ended", { preview: pv?.tag || null });
    pv?.onEnd?.();
  }

  // ------------------------------------------------------------ fast (media elements, pitch kept)

  _startFast(from) {
    // every take of every mic has its own player; each plays while the playhead is inside it
    const P = this.tracks.flatMap((t) => players(t).map((p) => ({ ...p, t })));
    const rate = this.rate;
    const gen = this.gen;
    const inside = (p, raw) => raw >= p.at() - 0.05 && raw < p.at() + p.dur;
    for (const p of P) {
      p.el.playbackRate = rate;
      p.el.preservesPitch = true; p.el.mozPreservesPitch = true; p.el.webkitPreservesPitch = true;
      p.el.currentTime = Math.max(0, from - p.at());
    }
    const wall0 = performance.now();
    let last = from, lastWall = wall0;
    const lead = () => P.find((p) => !p.el.paused && !p.el.seeking && inside(p, p.el.currentTime + p.at()));
    const fast = {
      // the clock: a player that's running, else the wall clock (between takes nothing plays)
      clock: () => { const p = lead(); return p ? p.el.currentTime + p.at() : last + ((performance.now() - lastWall) / 1000) * rate; },
      stop: () => { for (const p of P) p.el.pause(); cancelAnimationFrame(fast.raf); },
    };
    const step = () => {
      if (gen !== this.gen) return;
      let raw = fast.clock();
      if (this.mode === "edit") {
        const s = this.segments;
        const i = lowerBound(s, (x) => x[1] > raw + 0.01);
        if (i >= s.length) { this._raw = this.duration; this._stopAll(); this.emit("state", { playing: false, raw: this._raw, ended: true }); this.emit("ended", {}); return; }
        if (s[i][0] > raw + 0.02) { raw = s[i][0]; for (const p of P) if (inside(p, raw)) p.el.currentTime = Math.max(0, raw - p.at()); }
      }
      last = raw; lastWall = performance.now();
      for (const p of P) {
        if (!inside(p, raw)) { if (!p.el.paused) p.el.pause(); continue; }
        const want = raw - p.at();
        if (p.el.paused) { p.el.currentTime = Math.max(0, want); p.el.playbackRate = rate; p.el.play().catch(() => {}); }
        else if (Math.abs(p.el.currentTime - want) > 0.3) p.el.currentTime = Math.max(0, want);
        // mic mutes (approximate at this speed)
        p.el.muted = this.mutes.some((m) => m.track === p.t.id && raw >= m.a && raw < m.b);
      }
      if (raw >= this.duration - 0.02) { this._ended(); return; }
      fast.raf = requestAnimationFrame(step);
    };
    Promise.all(P.filter((p) => inside(p, from)).map((p) => p.el.play().catch(() => {}))).then(() => { if (gen === this.gen) fast.raf = requestAnimationFrame(step); });
    this.fast = fast;
  }

  // ------------------------------------------------------------ scrub + levels

  /** a short grain of sound at raw t (while dragging) */
  async scrub(raw, len = 0.07) {
    if (this.playing) return;
    this.ensureCtx(this.tracks[0]?.src?.sr);
    if (this.ctx.state === "suspended") { try { await this.ctx.resume(); } catch { return; } }
    const sr = this.ctx.sampleRate, n = Math.round(len * sr), now = this.ctx.currentTime + 0.01;
    for (const t of this.tracks) {
      if (!t.src) continue;
      const s0 = Math.round((raw - (t.offset || 0)) * t.src.sr);
      let pcm;
      try { pcm = await readVoice(t, s0, s0 + Math.round(len * t.src.sr)); }
      catch (e) { this.emit("error", e); return; }                     // (a file gone mid-drag: said once, not thrown at the timeline)
      if (t.src.sr !== sr) pcm = interp(pcm, 0, t.src.sr / sr, n);
      applyMutes(pcm, this.mutes, t.id, raw, sr);
      if (t.curve) applyCurve(pcm, t.curve, raw, sr);
      fade(pcm, 0, 0, Math.round(0.008 * sr), Math.round(0.012 * sr));
      const buf = this.ctx.createBuffer(1, pcm.length, sr);
      buf.copyToChannel(pcm, 0);
      const node = this.ctx.createBufferSource();
      node.buffer = buf; node.connect(t.node); node.start(now);
    }
  }

  /** peak level per track (0..1) for the meters */
  levels() {
    const out = {};
    for (const t of this.tracks) {
      if (!t.meter || !this.playing) { out[t.id] = 0; continue; }
      const a = (this._lvBuf ||= new Float32Array(1024));
      t.meter.getFloatTimeDomainData(a);
      let p = 0;
      for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > p) p = v; }
      out[t.id] = p;
    }
    return out;
  }
}

/**
 * the browser players of a track (fast playback): one per take, each with where it sits in time (read live, so a
 * take that moves is followed) -> [{el, at(), dur, wired}]
 */
function players(t) {
  if (t.parts?.length > 1) return t.parts.filter((p) => p.el).map((p) => (p.player ||= { el: p.el, at: () => p.offset, dur: p.src.duration }));
  // (a recording rests once it has run out, instead of being asked to play past its end on every frame)
  return t.el ? [(t.player ||= { el: t.el, at: () => t.offset || 0, dur: t.src?.duration || Infinity })] : [];
}

/** a track's samples [s0, s1) at its own rate: with the rumble filter when voice cleanup is on (t.curve) */
function readVoice(t, s0, s1) {
  return t.curve ? readFiltered((p, q) => t.src.readSamples(p, q), s0, s1, t.src.sr) : t.src.readSamples(s0, s1);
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

/** equal-power fades: crossfade in/out lengths (samples) + short edge fades */
function fade(pcm, xin, xout, edgeIn, edgeOut) {
  const n = pcm.length;
  const fin = Math.min(n, xin || edgeIn), fout = Math.min(n, xout || edgeOut);
  for (let i = 0; i < fin; i++) pcm[i] *= xin ? Math.sin((Math.PI / 2) * (i / fin)) : i / fin;
  for (let i = 0; i < fout; i++) pcm[n - 1 - i] *= xout ? Math.sin((Math.PI / 2) * (i / fout)) : i / fout;
}

/** silence one mic inside its mutes (8 ms ramps) - pcm starts at raw time t0 */
function applyMutes(pcm, mutes, trackId, t0, sr) {
  if (!mutes?.length) return;
  const t1 = t0 + pcm.length / sr;
  for (const m of mutes) {
    if (m.track !== trackId || m.b + MUTE_RAMP <= t0 || m.a - MUTE_RAMP >= t1) continue;
    const i0 = Math.max(0, Math.floor((m.a - t0) * sr)), i1 = Math.min(pcm.length, Math.ceil((m.b - t0) * sr));
    const r = Math.round(MUTE_RAMP * sr);
    for (let i = Math.max(0, i0 - r); i < Math.min(pcm.length, i1 + r); i++) {
      let g = 0;
      if (i < i0) g = (i0 - i) / r;
      else if (i >= i1) g = (i - i1 + 1) / r;
      pcm[i] *= Math.min(1, g);
    }
  }
}

export { fade, applyMutes, interp };
