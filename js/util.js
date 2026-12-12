// Small shared helpers. No DOM access at import time, so the pure parts can be unit-tested in Deno.

export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const r3 = (x) => Math.round(x * 1000) / 1000;            // seconds -> ms precision
export const ms = (x) => Math.round(x * 1000);

/** first index i in a sorted array where pred(arr[i]) is true (binary search) */
export function lowerBound(arr, pred) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(arr[mid])) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** "1:02:03.4" / "2:03.45" style display time */
export function fmtTime(t, { dec = 1, hours = false } = {}) {
  if (!Number.isFinite(t)) return "–";
  const neg = t < 0; t = Math.abs(t);
  const p = 10 ** dec;
  let tot = Math.round(t * p) / p;
  const h = Math.floor(tot / 3600); tot -= h * 3600;
  const m = Math.floor(tot / 60); tot -= m * 60;
  const s = dec > 0 ? tot.toFixed(dec).padStart(dec + 3, "0") : String(Math.round(tot)).padStart(2, "0");
  const body = h > 0 || hours ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  return (neg ? "-" : "") + body;
}

/** clock format used in project files: H:MM:SS.ss */
export function fmtClock(t) {
  t = Math.max(0, t);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
}

/** "1:02:03.45", "2:03.4", "75.2" -> seconds (null if not a clock) */
export function parseClock(str) {
  const m = String(str).trim().match(/^(?:(\d+):)?(?:(\d+):)?(\d+(?:[.,]\d+)?)$/);
  if (!m) return null;
  const parts = [m[1], m[2], m[3]].filter((x) => x !== undefined);
  let t = 0;
  for (const p of parts) t = t * 60 + parseFloat(p.replace(",", "."));
  return t;
}

/** "+35 ms" / "-1.20 s" */
export function fmtDelta(sec) {
  const a = Math.abs(sec);
  const sign = sec > 0 ? "+" : sec < 0 ? "−" : "±";
  return a < 1 ? `${sign}${Math.round(a * 1000)} ms` : `${sign}${a.toFixed(2)} s`;
}

/** "3.20 s" / "850 ms": how far something was moved in time (no sign) */
export function fmtShift(sec) {
  const a = Math.abs(sec);
  return a < 1 ? `${Math.round(a * 1000)} ms` : `${a.toFixed(a < 10 ? 2 : 1)} s`;
}

/** a time shift typed by a person: "1200" or "1200 ms", "1.5 s", "-850", "+2,5s", or a time "22:42.9", "1:05:00" -> seconds, or null */
export function parseShift(v) {
  const c = String(v).trim().replace(/−/g, "-").match(/^([+-]?)(?:(\d+):)?(\d+):(\d{1,2}(?:[.,]\d+)?)$/);
  if (c) { const x = Number(c[2] || 0) * 3600 + Number(c[3]) * 60 + parseFloat(c[4].replace(",", ".")); return c[1] === "-" ? -x : x; }
  const m = String(v).trim().replace(",", ".").match(/^([+\-−]?\d*\.?\d+)\s*(ms|s|secs?|seconds?)?$/i);
  if (!m) return null;
  const x = parseFloat(m[1].replace("−", "-"));
  return /^s/i.test(m[2] || "") ? x : x / 1000;
}

export function fmtDur(sec) {
  if (sec < 1) return `${Math.round(sec * 1000)} ms`;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 2 : 1)} s`;
  return fmtTime(sec, { dec: 0 });
}

/** a wait or a running time, for people: "8 s", "2 min 30 s", "14 min", "1 h 05 min" */
export function fmtWait(sec) {
  sec = Math.max(1, Math.round(sec));
  if (sec < 60) return `${sec} s`;
  if (sec < 600) { const m = Math.floor(sec / 60), s = Math.round((sec % 60) / 10) * 10; return s && s < 60 ? `${m} min ${s} s` : `${Math.round(sec / 60)} min`; }
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return m === 60 ? `${h + 1} h 00 min` : `${h} h ${String(m).padStart(2, "0")} min`;
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** word -> comparison key: lower case, straight apostrophes, punctuation trimmed from both ends */
export function normWord(w) {
  return String(w).toLowerCase().replace(/[’‘`]/g, "'").replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");
}

/** "“Rivera.”" -> ["“", "Rivera", ".”"]: the word and the punctuation around it (apostrophes stay in the word) */
export function splitPunct(s) {
  const m = /^([^\p{L}\p{N}']*)(.*?)([^\p{L}\p{N}']*)$/su.exec(s || "");
  return m ? [m[1], m[2], m[3]] : ["", s || "", ""];
}
export const dbToGain = (db) => (db <= -60 ? 0 : 10 ** (db / 20));

export function median(a) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function percentile(a, p) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const i = clamp((s.length - 1) * p, 0, s.length - 1), lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
export const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

let _uid = 0;
/** short unique id, unique within a page; seeded so ids from earlier sessions are not reused */
export function uid(prefix = "x", seed) {
  if (seed !== undefined) _uid = Math.max(_uid, seed);
  _uid += 1;
  return prefix + _uid.toString(36);
}
export function bumpUid(existingIds) {
  for (const id of existingIds) {
    const n = parseInt(String(id).replace(/^[a-z]+/i, ""), 36);
    if (Number.isFinite(n)) _uid = Math.max(_uid, n);
  }
}

export class Emitter {
  constructor() { this._h = new Map(); }
  on(ev, fn) { (this._h.get(ev) || this._h.set(ev, new Set()).get(ev)).add(fn); return () => this.off(ev, fn); }
  off(ev, fn) { this._h.get(ev)?.delete(fn); }
  emit(ev, ...a) { for (const fn of [...(this._h.get(ev) || [])]) { try { fn(...a); } catch (e) { console.error(ev, e); } } }
}

export function debounce(fn, wait) {
  let t = null;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => { t = null; fn(...a); }, wait); };
  d.flush = (...a) => { if (t) { clearTimeout(t); t = null; fn(...a); } };
  d.cancel = () => { clearTimeout(t); t = null; };
  return d;
}

export function throttle(fn, wait) {
  let last = 0, timer = null, lastArgs = null;
  return (...a) => {
    lastArgs = a;
    const now = performance.now();
    if (now - last >= wait) { last = now; fn(...a); }
    else if (!timer) timer = setTimeout(() => { timer = null; last = performance.now(); fn(...lastArgs); }, wait - (now - last));
  };
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** tiny hyperscript: h('div.cls#id', {attrs, onclick}, kids...) */
export function h(spec, attrs, ...kids) {
  const m = spec.match(/^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i);
  const el = document.createElement(m?.[1] || "div");
  for (const part of (m?.[2] || "").match(/[.#][\w-]+/g) || []) {
    if (part[0] === ".") el.classList.add(part.slice(1)); else el.id = part.slice(1);
  }
  if (attrs && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "style" && typeof v === "object") for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith("--")) el.style.setProperty(sk, sv); else el.style[sk] = sv; }
    else if (k === "html") el.innerHTML = v;
    else if (k === "text") el.textContent = v;
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}

export function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}

export function safeFileName(s) {
  return String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "untitled";
}

/** stable short hash (FNV-1a, 32 bit) -> base36 */
export function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

export const sleep = (ms_) => new Promise((r) => setTimeout(r, ms_));
export const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

/** sorted, merged copy of [a,b] intervals (gap: merge if closer than this) */
export function mergeIntervals(list, gap = 0) {
  const s = list.filter((x) => x[1] > x[0]).map((x) => [x[0], x[1]]).sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1] + gap) last[1] = Math.max(last[1], x[1]);
    else out.push(x);
  }
  return out;
}

/** total length of the union of intervals */
export const intervalsLength = (list) => mergeIntervals(list).reduce((s, [a, b]) => s + (b - a), 0);

/** overlap length of [a,b] with a merged interval list */
export function overlapLength(merged, a, b) {
  let s = 0;
  const i0 = Math.max(0, lowerBound(merged, (x) => x[1] > a));
  for (let i = i0; i < merged.length && merged[i][0] < b; i++) s += Math.max(0, Math.min(b, merged[i][1]) - Math.max(a, merged[i][0]));
  return s;
}
