// Original ("raw") timeline <-> edited ("out") timeline. The edit is the kept segments played back to back.
import { lowerBound } from "./util.js";

export class TimeMap {
  /** @param {Array<[number, number]>} segs sorted, non-overlapping kept segments (raw seconds) */
  constructor(segs) {
    this.segs = segs;
    this.cum = new Float64Array(segs.length);
    let acc = 0;
    for (let i = 0; i < segs.length; i++) { this.cum[i] = acc; acc += segs[i][1] - segs[i][0]; }
    this.total = acc;
  }
  static identity(duration) { return new TimeMap([[0, Math.max(duration, 0.001)]]); }

  /** index of the kept segment containing raw t, or -1 inside a cut */
  segAt(raw) {
    const i = lowerBound(this.segs, (s) => s[1] > raw);
    return i < this.segs.length && this.segs[i][0] <= raw ? i : -1;
  }
  /** first kept segment that ends after raw t (the one we are in, or the next one after a cut) */
  segFrom(raw) { return lowerBound(this.segs, (s) => s[1] > raw); }

  rawToOut(raw) {
    const i = this.segAt(raw);
    return i < 0 ? null : this.cum[i] + (raw - this.segs[i][0]);
  }
  /** inside a cut -> the output time where playback continues */
  rawToOutClamped(raw) {
    const i = this.segFrom(raw);
    if (i >= this.segs.length) return this.total;
    const s = this.segs[i];
    return this.cum[i] + Math.max(0, raw - s[0]);
  }
  outToRaw(out) {
    if (!this.segs.length) return out;
    const i = Math.max(0, lowerBound(this.cum, (c) => c > out) - 1);
    const s = this.segs[i];
    return Math.min(s[1], s[0] + Math.max(0, out - this.cum[i]));
  }
  segAtOut(out) { return Math.max(0, lowerBound(this.cum, (c) => c > out) - 1); }

  /** every join: output time + the raw edges on both sides */
  joins() {
    const out = [];
    for (let i = 1; i < this.segs.length; i++) out.push({ out: this.cum[i], rawA: this.segs[i - 1][1], rawB: this.segs[i][0], i });
    return out;
  }

  /** visible pieces for display range [o0, o1] of the edit: [{rawA, rawB, outA}] */
  piecesOut(o0, o1) {
    const res = [];
    let i = this.segAtOut(o0);
    for (; i < this.segs.length && this.cum[i] < o1; i++) {
      const s = this.segs[i], c = this.cum[i];
      const oa = Math.max(o0, c), ob = Math.min(o1, c + (s[1] - s[0]));
      if (ob > oa) res.push({ rawA: s[0] + (oa - c), rawB: s[0] + (ob - c), outA: oa });
    }
    return res;
  }
}

/** kept segments = [0, duration] minus the cuts. Slivers shorter than minLen are dropped (they'd only click). */
export function keepSegments(cuts, duration, minLen = 0.012) {
  const cs = cuts.map((c) => [Math.max(0, c.a), Math.min(duration, c.b)]).filter((c) => c[1] > c[0]).sort((p, q) => p[0] - q[0]);
  const out = [];
  let t = 0;
  for (const [a, b] of cs) {
    if (a > t && a - t >= minLen) out.push([t, a]);
    t = Math.max(t, b);
  }
  if (duration - t >= minLen) out.push([t, duration]);
  return out;
}
