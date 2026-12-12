// Lining up recordings made on separate devices: a camera started a few seconds after the audio recorder, or two
// phones started one after the other. Every recording of one conversation gets louder and quieter at the same moments
// (words, breaths, pauses), whatever mic made it, so the shift between two files is where their loudness curves match
// best. Pure functions (unit-tested): loudness curves in, a shift and how sure it is out.
import { HOP } from "./timing.js";

/**
 * loudness curve (10 ms steps) -> what gets compared: the log loudness minus its own running average, so a quiet room
 * mic and a loud close mic look alike, then clipped and scaled to zero mean and unit spread. dec: steps averaged into one.
 */
export function syncFeature(env, dec = 1) {
  const n = Math.floor(env.length / dec);
  const lg = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < dec; k++) s += env[i * dec + k] || 0;
    lg[i] = Math.log10(s / dec + 1e-5);
  }
  // the running average over ±0.8 s leaves the rhythm of the speech (syllables, words, pauses), not the level
  const W = Math.max(1, Math.round(0.8 / (HOP * dec)));
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + lg[i];
  const out = new Float64Array(n);
  let m = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - W), b = Math.min(n, i + W + 1);
    out[i] = lg[i] - (pre[b] - pre[a]) / (b - a);
    m += out[i];
  }
  m /= Math.max(1, n);
  let v = 0;
  for (let i = 0; i < n; i++) { out[i] -= m; v += out[i] * out[i]; }
  const sd = Math.sqrt(v / Math.max(1, n)) || 1;
  for (let i = 0; i < n; i++) out[i] = Math.max(-3, Math.min(3, out[i] / sd));
  return out;
}

// ---------------------------------------------------------------- FFT (radix 2, in place)

const tables = new Map();
function twiddles(n) {
  let t = tables.get(n);
  if (!t) {
    t = { c: new Float64Array(n / 2), s: new Float64Array(n / 2) };
    for (let k = 0; k < n / 2; k++) { t.c[k] = Math.cos((2 * Math.PI * k) / n); t.s[k] = -Math.sin((2 * Math.PI * k) / n); }
    tables.clear();                               // one size at a time is all that's ever needed
    tables.set(n, t);
  }
  return t;
}

export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  const { c, s } = twiddles(n), sg = inverse ? -1 : 1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const wr = c[k * step], wi = sg * s[k * step];
        const a = i + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/** sums of the products ref[t] * x[t - L] for every shift L (index L for L >= 0, n + L for L < 0) */
export function crossSums(ref, x) {
  let n = 1;
  while (n < ref.length + x.length) n <<= 1;
  const reA = new Float64Array(n), imA = new Float64Array(n), reB = new Float64Array(n), imB = new Float64Array(n);
  reA.set(ref); reB.set(x);
  fft(reA, imA); fft(reB, imB);
  for (let k = 0; k < n; k++) {                           // A * conj(B)
    const re = reA[k] * reB[k] + imA[k] * imB[k], im = imA[k] * reB[k] - reA[k] * imB[k];
    reA[k] = re; imA[k] = im;
  }
  fft(reA, imA, true);
  return { sums: reA, n };
}

export function prefix(a) {
  const p = new Float64Array(a.length + 1), q = new Float64Array(a.length + 1);
  for (let i = 0; i < a.length; i++) { p[i + 1] = p[i] + a[i]; q[i + 1] = q[i] + a[i] * a[i]; }
  return { p, q };
}

/** correlation (Pearson) of ref[t] and x[t - L] over the part where both exist, from the sum of products */
export function pearson(sum, P, Q, L, nR, nX) {
  const a = Math.max(0, L), b = Math.min(nR, nX + L), n = b - a;
  if (n < 2) return { r: 0, n: Math.max(0, n) };
  const sr = P.p[b] - P.p[a], sr2 = P.q[b] - P.q[a], sx = Q.p[b - L] - Q.p[a - L], sx2 = Q.q[b - L] - Q.q[a - L];
  const den = Math.sqrt(Math.max(0, sr2 - (sr * sr) / n) * Math.max(0, sx2 - (sx * sx) / n));
  return { r: den > 0 ? (sum - (sr * sx) / n) / den : 0, n };
}

function directSum(ref, x, L) {
  const a = Math.max(0, L), b = Math.min(ref.length, x.length + L);
  let s = 0;
  for (let t = a; t < b; t++) s += ref[t] * x[t - L];
  return s;
}

/**
 * The shift between two loudness curves of the same conversation (10 ms steps): x[t - lag] matches ref[t], so a
 * positive lag means x started that many seconds after ref. -> {lag (s), r (correlation at the match, 0..1),
 * z (how far the match stands out from all other shifts), ratio (best match / best match elsewhere), overlap (s), sure}
 * or null when the two don't overlap enough to tell.
 */
export function findLag(refEnv, xEnv, { minOverlap = 20, maxLag = Infinity } = {}) {
  const shorter = Math.min(refEnv.length, xEnv.length);
  const minN1 = Math.max(Math.round(Math.min(minOverlap, (shorter * HOP) * 0.6) / HOP), Math.round(shorter * 0.25), 300);
  if (shorter < minN1) return null;
  // the coarse search runs on steps of 20 ms or more, so even two long recordings fit one FFT of 2^20 points
  const dec = Math.max(2, Math.ceil((refEnv.length + xEnv.length) / (1 << 20)));
  const R = syncFeature(refEnv, dec), X = syncFeature(xEnv, dec);
  const nR = R.length, nX = X.length;
  const { sums, n } = crossSums(R, X);
  const PR = prefix(R), PX = prefix(X);
  const minN = Math.max(2, Math.floor(minN1 / dec));
  const maxL = Math.floor(maxLag / (HOP * dec));
  const rs = [];                                          // [L, r]
  for (let L = -(nX - minN); L <= nR - minN; L++) {
    if (Math.abs(L) > maxL) continue;
    const { r, n: ov } = pearson(sums[L >= 0 ? L : n + L], PR, PX, L, nR, nX);
    if (ov >= minN) rs.push([L, r]);
  }
  if (rs.length < 3) return null;
  let best = rs[0];
  let mean = 0;
  for (const e of rs) { if (e[1] > best[1]) best = e; mean += e[1]; }
  mean /= rs.length;
  let v = 0;
  for (const e of rs) v += (e[1] - mean) ** 2;
  const sd = Math.sqrt(v / rs.length) || 1e-9;
  const away = Math.round(1.0 / (HOP * dec));               // the best match more than a second away from this one
  let second = 1e-9;
  for (const e of rs) if (Math.abs(e[0] - best[0]) > away && e[1] > second) second = e[1];

  // fine search on the 10 ms curves around the coarse match, then between steps (parabola through the top three)
  const R1 = syncFeature(refEnv, 1), X1 = syncFeature(xEnv, 1);
  const P1 = prefix(R1), Q1 = prefix(X1);
  const at = (L) => pearson(directSum(R1, X1, L), P1, Q1, L, R1.length, X1.length).r;
  let L1 = best[0] * dec, r1 = at(L1);
  for (let L = best[0] * dec - 2 * dec; L <= best[0] * dec + 2 * dec; L++) { const r = at(L); if (r > r1) { r1 = r; L1 = L; } }
  const rm = at(L1 - 1), rp = at(L1 + 1);
  const den = rm - 2 * r1 + rp;
  const frac = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (rm - rp)) / den)) : 0;
  const z = (best[1] - mean) / sd, ratio = best[1] / Math.max(second, 1e-9);
  const ov = pearson(0, PR, PX, best[0], nR, nX).n * HOP * dec;
  return {
    lag: Math.round((L1 + frac) * HOP * 1000) / 1000,
    r: Math.round(r1 * 1000) / 1000, z: Math.round(z * 10) / 10, ratio: Math.round(ratio * 100) / 100,
    overlap: Math.round(ov), sure: isSure({ r: r1, z, ratio }),
  };
}

/** a match good enough to act on without asking: clearly the same conversation, and clearly this shift */
export const isSure = ({ r, z, ratio }) => r >= 0.25 && z >= 6 && ratio >= 1.3;

/** the loudness curves of several mics added up (they share one clock), as one curve */
export function sumEnvs(envs) {
  const n = Math.max(0, ...envs.map((e) => e.length));
  const out = new Float32Array(n);
  for (const e of envs) for (let i = 0; i < e.length; i++) out[i] += e[i];
  return out;
}
