// Subtitles (SRT / VTT) -> cues -> words, and aligning one transcript's words to another's timings.
import { normWord, lowerBound, r3 } from "./util.js";

const TIME = /(\d+:)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
function parseTs(s) {
  const m = s.match(TIME);
  if (!m) return null;
  const h = m[1] ? parseInt(m[1]) : 0;
  return h * 3600 + parseInt(m[2]) * 60 + parseInt(m[3]) + parseInt(m[4].padEnd(3, "0")) / 1000;
}

function cleanText(t) {
  return t
    .replace(/<\/?(?:i|b|u|font|c)[^>]*>/gi, "")
    .replace(/\{\\[^}]*\}/g, "")            // {\an8} style tags
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ").trim();
}

/** SRT or WebVTT text -> [{a, b, text, spk}] sorted by start */
export function parseSubtitles(raw) {
  const text = String(raw).replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const blocks = text.split(/\n\s*\n/);
  const cues = [];
  for (const blk of blocks) {
    const lines = blk.split("\n").map((l) => l.trim()).filter((l) => l.length);
    const ti = lines.findIndex((l) => l.includes("-->"));
    if (ti < 0) continue;
    const [l, r] = lines[ti].split("-->");
    const a = parseTs(l), b = parseTs(r);
    if (a === null || b === null) continue;
    let body = lines.slice(ti + 1).join(" ");
    let spk = null;
    const v = body.match(/^<v(?:\.[\w.-]+)?\s+([^>]+)>/i);          // VTT voice tag
    if (v) { spk = v[1].trim(); body = body.replace(/<\/?v[^>]*>/gi, ""); }
    body = cleanText(body);
    if (!body) continue;
    cues.push({ a, b: Math.max(b, a + 0.05), text: body, spk });
  }
  cues.sort((p, q) => p.a - q.a);
  // "Name: text" speaker prefixes - only when they're clearly a pattern (not a stray "Note: ...")
  const pre = /^([A-Z][\w.'-]*(?: [A-Z][\w.'-]*){0,2}|Speaker \d+):\s+/;
  const withPre = cues.filter((c) => !c.spk && pre.test(c.text)).length;
  if (withPre >= Math.max(3, cues.length * 0.2)) {
    for (const c of cues) {
      const m = !c.spk && c.text.match(pre);
      if (m) { c.spk = m[1]; c.text = c.text.slice(m[0].length); }
    }
  }
  return cues.map((c, i) => ({ ...c, i }));
}

/** words with punctuation attached ("legend." "Y'all,"); lone punctuation sticks to the word before */
export function tokenize(text) {
  const out = [];
  for (const t of String(text).split(/\s+/)) {
    if (!t) continue;
    if (!/[\p{L}\p{N}]/u.test(t) && out.length) out[out.length - 1] += t;
    else out.push(t);
  }
  return out;
}

/** rough speaking length of a word (relative units) */
export function wordWeight(w) {
  const n = normWord(w);
  if (!n) return 0.5;
  let syl;
  if (/^\d+$/.test(n)) syl = Math.min(8, n.length * 1.4);
  else syl = Math.max(1, (n.match(/[aeiouy]+/g) || []).length - (/[^aeiou]e$/.test(n) && n.length > 3 ? 1 : 0));
  return 0.35 + syl + n.length * 0.06 + (/[,.;:!?]$/.test(w) ? 0.35 : 0);
}

/** cues -> words, each line's time shared out by word weight (the speakers come from the mics, see timing.js) */
export function cuesToWords(cues) {
  const words = [];
  let floor = 0;
  for (const c of cues) {
    const toks = tokenize(c.text);
    if (!toks.length) continue;
    const a = Math.max(c.a, floor), b = Math.max(c.b, a + 0.05);
    const ws = toks.map(wordWeight), tot = ws.reduce((x, y) => x + y, 0);
    let acc = 0;
    toks.forEach((w, k) => {
      const s = a + ((b - a) * acc) / tot;
      acc += ws[k];
      const e = a + ((b - a) * acc) / tot;
      words.push({ w, s: r3(s), e: r3(e), c: c.i, src: "est" });
    });
    floor = b;
  }
  words.forEach((w, i) => (w.i = i));
  return words;
}

/** Levenshtein similarity 0..1 (for names the two transcripts spell differently) */
export function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const m = a.length, n = b.length;
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[n] / Math.max(m, n);
}

function wordScore(x, y) {
  if (x === y) return 3;
  if (x.length >= 3 && y.length >= 3 && similarity(x, y) >= 0.6) return 1;
  return -2;
}

/**
 * Give `words` (e.g. an imported transcript, cue timings) the timings of `ref` (e.g. the automatic transcript's
 * word timings) wherever the two agree. Aligned cue by cue (each cue against the reference words near it).
 * Mutates words (s, e, src="ref") and returns stats.
 */
export function alignToReference(words, ref, { win = 1.2 } = {}) {
  if (!words.length || !ref.length) return { matched: 0, total: words.length, ratio: 0, medShift: 0 };
  const R = ref.map((r) => normWord(r.w));
  const byCue = new Map();
  for (const w of words) (byCue.get(w.c) || byCue.set(w.c, []).get(w.c)).push(w);
  let matched = 0;
  const shifts = [];
  const taken = new Map();   // ref index -> word (one ref word feeds one word)
  for (const ws of byCue.values()) {
    const t0 = ws[0].s - win, t1 = ws[ws.length - 1].e + win;
    const j0 = lowerBound(ref, (r) => r.e > t0);
    let j1 = j0;
    while (j1 < ref.length && ref[j1].s < t1) j1++;
    const n = ws.length, m = j1 - j0;
    if (!m) continue;
    const A = ws.map((w) => normWord(w.w));
    // semi-global Needleman-Wunsch (free skips of reference words at both ends)
    const S = new Float32Array((n + 1) * (m + 1)), D = new Uint8Array((n + 1) * (m + 1));
    const ix = (i, j) => i * (m + 1) + j;
    for (let i = 1; i <= n; i++) { S[ix(i, 0)] = -i; D[ix(i, 0)] = 2; }
    for (let j = 1; j <= m; j++) { S[ix(0, j)] = 0; D[ix(0, j)] = 3; }
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        const dg = S[ix(i - 1, j - 1)] + wordScore(A[i - 1], R[j0 + j - 1]);
        const up = S[ix(i - 1, j)] - 1;                                  // word with no reference
        const lf = S[ix(i, j - 1)] - (i === n ? 0 : 1);                  // extra reference word
        if (dg >= up && dg >= lf) { S[ix(i, j)] = dg; D[ix(i, j)] = 1; }
        else if (up >= lf) { S[ix(i, j)] = up; D[ix(i, j)] = 2; }
        else { S[ix(i, j)] = lf; D[ix(i, j)] = 3; }
      }
    }
    let i = n, j = m;
    const pairs = [];
    while (i > 0 && j > 0) {
      const d = D[ix(i, j)];
      if (d === 1) { if (wordScore(A[i - 1], R[j0 + j - 1]) > 0) pairs.push([i - 1, j0 + j - 1]); i--; j--; }
      else if (d === 2) i--;
      else j--;
    }
    for (const [wi, rj] of pairs) {
      const w = ws[wi], r = ref[rj];
      const prev = taken.get(rj);
      if (prev && Math.abs(prev.s - r.s) <= Math.abs(w.s - r.s)) continue;
      if (prev) delete prev._ref;
      taken.set(rj, w);
      w._ref = rj;
    }
  }
  // apply: matched words take the reference timing; the ones in between are spread across the gap
  const anchors = [];
  for (const w of words) if (w._ref !== undefined) anchors.push(w);
  for (const w of anchors) {
    const r = ref[w._ref];
    shifts.push(r.s - w.s);
    w.s = r3(r.s); w.e = r3(Math.max(r.e, r.s + 0.03)); w.src = "ref"; matched++;
    delete w._ref;
  }
  let k = 0;
  while (k < words.length) {
    if (words[k].src === "ref") { k++; continue; }
    let j = k;
    while (j < words.length && words[j].src !== "ref") j++;
    const left = k > 0 ? words[k - 1] : null, right = j < words.length ? words[j] : null;
    if (left && right) {
      const a = left.e, b = Math.max(right.s, a + 0.02 * (j - k));
      if (b - a < 0.02 * (j - k) + 4) {   // only spread over sane gaps; long gaps keep their cue timing
        const ws = words.slice(k, j).map((w) => wordWeight(w.w)), tot = ws.reduce((x, y) => x + y, 0);
        let acc = 0;
        for (let q = k; q < j; q++) {
          words[q].s = r3(a + ((b - a) * acc) / tot); acc += ws[q - k];
          words[q].e = r3(a + ((b - a) * acc) / tot); words[q].src = "interp";
        }
      }
    }
    k = j;
  }
  for (let q = 1; q < words.length; q++) if (words[q].s < words[q - 1].s) words[q].s = words[q - 1].s;   // keep order
  shifts.sort((p, q) => Math.abs(p) - Math.abs(q));
  return { matched, total: words.length, ratio: matched / words.length, medShift: shifts.length ? shifts[shifts.length >> 1] : 0 };
}

/** words -> SRT text (times already mapped by the caller) */
export function toSRT(events) {
  const ts = (t) => {
    const tot = Math.round(Math.max(0, t) * 1000);           // whole ms first, so 59.9996 s can't print as 59,000
    const h = Math.floor(tot / 3600000), m = Math.floor((tot % 3600000) / 60000), s = Math.floor((tot % 60000) / 1000), msec = tot % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(msec).padStart(3, "0")}`;
  };
  return events.map((e, k) => `${k + 1}\n${ts(e.a)} --> ${ts(e.b)}\n${e.text}\n`).join("\n");
}
