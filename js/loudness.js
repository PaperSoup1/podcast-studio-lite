// Loudness the way streaming services and broadcasters measure it (ITU-R BS.1770 / EBU R128): K-weighting, 400 ms
// blocks every 100 ms, the absolute gate at -70 LUFS and the relative gate 10 LU under. Plus the parts a finished mix
// needs: a peak limiter that looks ahead (no clipping, no pumping), a true-peak reading, and a few plain filters.
// Pure functions and small classes, no browser APIs (unit-tested).

const LOG10 = Math.log10;

/** biquad coefficients {b0,b1,b2,a1,a2} (a0 = 1) */
function norm(b0, b1, b2, a0, a1, a2) { return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }; }

/**
 * The two K-weighting stages for any sample rate: the head's high shelf (+4 dB above ~1.7 kHz) and the
 * low-cut (RLB, ~38 Hz). Derived from the analog prototype like libebur128, so 44.1 kHz and 48 kHz both match the
 * coefficients printed in BS.1770 for 48 kHz.
 */
export function kWeighting(sr) {
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / sr);
  const Vh = 10 ** (G / 20), Vb = Vh ** 0.4996667741545416;
  const shelf = norm(Vh + (Vb * K) / Q + K * K, 2 * (K * K - Vh), Vh - (Vb * K) / Q + K * K, 1 + K / Q + K * K, 2 * (K * K - 1), 1 - K / Q + K * K);
  f0 = 38.13547087602444; Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / sr);
  // (the low-cut's numerator is 1, -2, 1 as printed in the standard: not divided by a0)
  const d = 1 + K / Q + K * K;
  const hp = { b0: 1, b1: -2, b2: 1, a1: (2 * (K * K - 1)) / d, a2: (1 - K / Q + K * K) / d };
  return [shelf, hp];
}

/** 2nd-order Butterworth high-pass (RBJ cookbook): rumble and hum filter for voices */
export function highpass(sr, f, q = Math.SQRT1_2) {
  const w = (2 * Math.PI * f) / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  return norm((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al);
}

/** a biquad with its own memory, run over blocks in order */
export class Biquad {
  constructor(co) { this.c = co; this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0; }
  reset() { this.x1 = this.x2 = this.y1 = this.y2 = 0; }
  /** filters x in place (or into out) */
  run(x, out = x) {
    const { b0, b1, b2, a1, a2 } = this.c;
    let { x1, x2, y1, y2 } = this;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      const y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = y;
      out[i] = y;
    }
    // (denormals: keep the memory from creeping towards tiny numbers in long silences)
    this.x1 = x1; this.x2 = x2; this.y1 = Math.abs(y1) < 1e-25 ? 0 : y1; this.y2 = Math.abs(y2) < 1e-25 ? 0 : y2;
    return out;
  }
}

export const ABS_GATE = -70;
export const REL_GATE = -10;

/** mean square -> LUFS (the -0.691 offset makes a 1 kHz tone read the same in LUFS as in dBFS RMS) */
export const toLufs = (ms) => (ms > 0 ? -0.691 + 10 * LOG10(ms) : -Infinity);

/**
 * Measures a mono signal fed in blocks of any size. channels = how many identical channels it will be played on
 * (a mono voice in a stereo file counts twice, +3 dB, exactly as a meter reading that file would).
 */
export class LoudnessMeter {
  constructor(sr, { channels = 1 } = {}) {
    this.sr = sr; this.channels = channels;
    this.k = kWeighting(sr).map((c) => new Biquad(c));
    this.hop = Math.round(sr * 0.1);          // 100 ms sub-blocks; a 400 ms block = 4 of them (75% overlap)
    this.acc = 0; this.n = 0;
    this.sub = [];                            // mean square of each 100 ms sub-block
    this.buf = new Float32Array(4096);
  }
  push(x) {
    if (this.buf.length < x.length) this.buf = new Float32Array(x.length);
    const y = this.buf.subarray(0, x.length);
    this.k[0].run(x, y); this.k[1].run(y);
    for (let i = 0; i < y.length; i++) {
      this.acc += y[i] * y[i];
      if (++this.n === this.hop) { this.sub.push(this.acc / this.hop); this.acc = 0; this.n = 0; }
    }
  }
  /** mean square of every 400 ms block (blocks start every 100 ms), times the channel count */
  blocks() {
    const s = this.sub, out = [];
    for (let i = 0; i + 4 <= s.length; i++) out.push(((s[i] + s[i + 1] + s[i + 2] + s[i + 3]) / 4) * this.channels);
    return out;
  }
  /** integrated loudness (LUFS), -Infinity when everything is quieter than the absolute gate */
  integrated() { return gatedLoudness(this.blocks()); }
  /** loudness range (LU, EBU Tech 3342): how far the loud and quiet parts are apart */
  range() {
    const s = this.sub, st = [];
    for (let i = 0; i + 30 <= s.length; i += 10) { let a = 0; for (let k = i; k < i + 30; k++) a += s[k]; st.push((a / 30) * this.channels); }
    const abs = st.filter((m) => toLufs(m) > ABS_GATE);
    if (abs.length < 2) return 0;
    const rel = toLufs(abs.reduce((p, q) => p + q, 0) / abs.length) - 20;
    const L = abs.map(toLufs).filter((l) => l > rel).sort((p, q) => p - q);
    if (L.length < 2) return 0;
    const q = (f) => L[Math.min(L.length - 1, Math.max(0, Math.round(f * (L.length - 1))))];
    return q(0.95) - q(0.1);
  }
}

/** BS.1770 gating over block mean squares -> LUFS */
export function gatedLoudness(blocks) {
  const a = blocks.filter((m) => toLufs(m) > ABS_GATE);
  if (!a.length) return -Infinity;
  const rel = toLufs(a.reduce((p, q) => p + q, 0) / a.length) + REL_GATE;
  const b = a.filter((m) => toLufs(m) > rel);
  return b.length ? toLufs(b.reduce((p, q) => p + q, 0) / b.length) : -Infinity;
}

// ---------------------------------------------------------------- true peak (4x oversampling)

const TP_TAPS = 12;                         // per phase: 48 taps in all, the size of the filter in BS.1770 Annex 2
let tpTable = null;
/** the 4 phases of a 48-tap windowed-sinc interpolator (phase p makes the samples p/4 of the way to the next) */
function tpPhases() {
  if (tpTable) return tpTable;
  const L = 4, N = TP_TAPS * L, c = (N - 1) / 2, out = [];
  for (let p = 0; p < L; p++) {
    const h = new Float64Array(TP_TAPS);
    for (let j = 0; j < TP_TAPS; j++) {
      const n = j * L + p, x = (n - c) / L;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      h[j] = sinc * (0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (N - 1)));     // Hann window
    }
    const s = h.reduce((a, b) => a + b, 0);
    for (let j = 0; j < TP_TAPS; j++) h[j] /= s;                            // each phase passes DC unchanged
    out.push(h);
  }
  return (tpTable = out);
}

/**
 * running true-peak meter: the highest level of the signal and of the 4x oversampled one in between (linear).
 * The in-between values are only worked out near samples that could make a new peak (no phase of the filter adds up
 * to more than PHASE_SUM, so a window of samples all under peak / PHASE_SUM can't), which keeps it fast.
 */
const PHASE_SUM = 1.7;
export class TruePeak {
  constructor() { this.h = tpPhases(); this.hist = new Float64Array(TP_TAPS); this.pos = 0; this.peak = 0; this.near = 0; }
  push(x) {
    const H = this.h, hist = this.hist, N = TP_TAPS;
    for (let i = 0; i < x.length; i++) {
      hist[this.pos] = x[i];
      this.pos = (this.pos + 1) % N;
      const a = Math.abs(x[i]);
      if (a > this.peak) this.peak = a;
      if (a * PHASE_SUM >= this.peak) this.near = N;            // this sample stays in the window for N more steps
      if (this.near <= 0) continue;
      this.near--;
      for (let p = 0; p < 4; p++) {
        const h = H[p];
        let y = 0;
        for (let j = 0; j < N; j++) y += h[j] * hist[(this.pos - 1 - j + 2 * N) % N];    // newest sample first
        const v = Math.abs(y);
        if (v > this.peak) this.peak = v;
      }
    }
  }
  get db() { return this.peak > 0 ? 20 * LOG10(this.peak) : -Infinity; }
}

// ---------------------------------------------------------------- the limiter

/**
 * Look-ahead peak limiter: no sample ever goes over `ceiling` (linear), and the gain glides down over the
 * look-ahead time before a peak instead of jumping (no clicks), then recovers with `releaseMs`. The output is the
 * input delayed by the look-ahead; process() keeps the length (the first call starts with that much silence) and
 * flush() hands back the delayed tail.
 */
export class Limiter {
  /** truePeak: also keep the peaks between samples (4x oversampled) under the ceiling, as a true-peak meter reads it */
  constructor(sr, { ceiling = 10 ** (-2 / 20), lookaheadMs = 5, releaseMs = 60, truePeak = false } = {}) {
    this.c = ceiling;
    if (truePeak) { this.tp = tpPhases(); this.th = new Float64Array(TP_TAPS); this.tpos = 0; this.near = 0; }
    this.L = Math.max(1, Math.round((sr * lookaheadMs) / 1000));
    this.rel = 1 - Math.exp(-1 / Math.max(1, (sr * releaseMs) / 1000));
    this.delay = new Float32Array(Math.max(1, this.L - 1));   // audio waiting to come out (L - 1 samples)
    this.dpos = 0;
    // sliding minimum of the needed gain over the last L samples (monotonic deque of [index, value])
    this.qi = new Float64Array(this.L + 1); this.qv = new Float64Array(this.L + 1); this.qh = 0; this.qn = 0;
    // moving average of that minimum over L samples
    this.ring = new Float64Array(this.L).fill(1); this.rpos = 0; this.sum = this.L;
    this.g = 1; this.i = 0; this.reduced = 0;   // reduced = how many samples were turned down (for the report)
    this.minGain = 1;
  }
  _step(x) {
    const L = this.L, i = this.i++;
    let a = Math.abs(x);
    if (this.tp) {
      // the peaks between the last samples (centred ~6 samples back: well inside the look-ahead window)
      const N = TP_TAPS, th = this.th;
      th[this.tpos] = x; this.tpos = (this.tpos + 1) % N;
      if (a * PHASE_SUM >= this.c) this.near = N;
      if (this.near > 0) {
        this.near--;
        for (let p = 0; p < 4; p++) {
          const h = this.tp[p];
          let y = 0;
          for (let j = 0; j < N; j++) y += h[j] * th[(this.tpos - 1 - j + 2 * N) % N];
          if (Math.abs(y) > a) a = Math.abs(y);
        }
      }
    }
    const need = a > this.c ? this.c / a : 1;
    // deque: drop larger values from the back, push, drop expired from the front
    const cap = this.qi.length;
    while (this.qn && this.qv[(this.qh + this.qn - 1) % cap] >= need) this.qn--;
    const t = (this.qh + this.qn) % cap; this.qi[t] = i; this.qv[t] = need; this.qn++;
    while (this.qi[this.qh] <= i - L) { this.qh = (this.qh + 1) % cap; this.qn--; }
    const m = this.qv[this.qh];
    this.sum += m - this.ring[this.rpos]; this.ring[this.rpos] = m; this.rpos = (this.rpos + 1) % L;
    const s = Math.min(1, this.sum / L);
    // down: follow at once (the average already makes it a glide); up: release slowly
    this.g = s < this.g ? s : this.g + (s - this.g) * this.rel;
    if (this.g < this.minGain) this.minGain = this.g;
    // the sample that comes out now went in L - 1 samples ago: every minimum averaged into g covered it
    const out = L > 1 ? this.delay[this.dpos] : x;
    if (L > 1) { this.delay[this.dpos] = x; this.dpos = (this.dpos + 1) % (L - 1); }
    const y = out * this.g;
    if (this.g < 0.999) this.reduced++;
    // (numerical safety: never let a rounding error poke through the ceiling)
    return y > this.c ? this.c : y < -this.c ? -this.c : y;
  }
  /** -> a new Float32Array of the same length (delayed by lookahead - 1 samples) */
  process(x) {
    const y = new Float32Array(x.length);
    for (let k = 0; k < x.length; k++) y[k] = this._step(x[k]);
    return y;
  }
  /** the delayed tail: lookahead - 1 samples */
  flush() {
    const n = this.L - 1, y = new Float32Array(n);
    for (let k = 0; k < n; k++) y[k] = this._step(0);
    return y;
  }
  get latency() { return this.L - 1; }
}

/** dB <-> linear */
export const dbToLin = (db) => 10 ** (db / 20);
export const linToDb = (g) => (g > 0 ? 20 * LOG10(g) : -Infinity);
