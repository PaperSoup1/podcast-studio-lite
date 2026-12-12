// Subtitles (SRT / VTT) -> cues -> words, and aligning one transcript's words to another's timings.
import { normWord, lowerBound, r3 } from "./util.js";

const TIME = /(\d+:)?(\d{1,2}):(\d{2})(?:[,.](\d{1,3}))?/;
function parseTs(s) {
  const m = s.match(TIME);
  if (!m) return null;
  const h = m[1] ? parseInt(m[1]) : 0;
  return (h * 3600000 + parseInt(m[2]) * 60000 + parseInt(m[3]) * 1000 + parseInt((m[4] || "0").padEnd(3, "0"))) / 1000;
}

const KARAOKE = /<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}>/;     // a word's time inside a line (automatic captions)

function cleanText(t) {
  return t
    .replace(/<\/?(?:i|b|u|font|c|ruby|rt|lang|span)\b[^>]*>/gi, "")
    .replace(new RegExp(KARAOKE.source, "g"), "")
    .replace(/\{\\[^}]*\}/g, "")            // {\an8} style tags
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ").trim();
}

/** SRT, WebVTT, YouTube (.sbv) or styled (.ass / .ssa) subtitles -> [{a, b, text, spk}] sorted by start */
export function parseSubtitles(raw) {
  const text = String(raw).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/^\s*[[{]/.test(text)) { const j = parseJsonTranscript(text); if (j) return numbered(j); }
  if (/^Dialogue:/m.test(text)) return numbered(parseAss(text));
  if (!/-->/.test(text) && !SBV_ANY.test(text)) return numbered(parseTimedText(text));
  // line by line: a time line starts a cue, its text runs to the next empty line (or, in files that lost their empty
  // lines, to the next time line, without the number in front of it). A line of only spaces doesn't end a cue.
  const raws = [];
  let cur = null, gap = false;
  for (const line of text.split("\n")) {
    const l = line.trim();
    if (!l && line.length) continue;
    if (l.includes("-->") || SBV.test(l)) {
      const [L, R] = l.includes("-->") ? l.split("-->") : l.split(",");
      const a = parseTs(L), b = parseTs(R ?? "");
      if (a === null || b === null) { cur = null; continue; }
      if (cur && !gap && /^\d+$/.test(cur.lines[cur.lines.length - 1] || "")) cur.lines.pop();
      cur = { a, b, lines: [] };
      raws.push(cur);
      gap = false;
      continue;
    }
    if (!l) { gap = true; continue; }
    if (cur && !gap) cur.lines.push(l);
  }
  // automatic captions roll: each cue repeats the line before and adds the new words with their times. Only the timed
  // lines are new. Captions that roll without times repeat the last line of the cue before as their first.
  const rolling = raws.some((c) => c.lines.some((l) => KARAOKE.test(l)));
  // ("- " or ">>" in front of a line marks a change of speaker)
  const unmark = (l) => l.replace(/^(?:>>\s*|-\s+)/, "");
  const norm = (l) => cleanText(unmark(l).replace(/<\/?v\b[^>]*>/gi, ""));
  const cues = [];
  let prev = [];
  for (const c of raws) {
    const said = c.lines.map(norm);
    let keep = c.lines.map((_, k) => k);
    if (rolling) keep = keep.filter((k) => KARAOKE.test(c.lines[k]) || !prev.includes(said[k]));
    else if (keep.length > 1 && prev.length && said[0] === prev[prev.length - 1]) keep.shift();
    prev = said;
    let body = keep.map((k) => unmark(c.lines[k])).join(" ");
    let spk = null;
    const v = body.match(/^<v(?:\.[\w.-]+)?\s+([^>]+)>/i);          // VTT voice tag
    if (v) spk = v[1].trim();
    body = cleanText(body.replace(/<\/?v\b[^>]*>/gi, ""));
    if (!body) continue;
    cues.push({ a: c.a, b: Math.max(c.b, c.a + 0.05), text: body, spk });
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
  return numbered(cues);
}

const numbered = (cues) => cues.map((c, i) => ({ ...c, i }));
const SBV = /^\d+:\d{2}:\d{2}\.\d{1,3},\d+:\d{2}:\d{2}\.\d{1,3}$/;
const SBV_ANY = /^\d+:\d{2}:\d{2}\.\d{1,3},\d+:\d{2}:\d{2}\.\d{1,3}$/m;

/**
 * words with their own times -> caption lines that keep them ({a, b, text, spk, ws: [{w, a, b}]}): a new line at a new
 * speaker, a pause of a second or more, the end of a sentence, or every 14 words
 */
function wordsToCues(words) {
  const cues = [];
  let cur = null;
  for (const w of words) {
    const brk = !cur || w.spk !== cur.spk || w.a - cur.b >= 1 || cur.ws.length >= 14 ||
      (cur.ws.length >= 3 && /[.?!]["')\]]*$/.test(cur.ws[cur.ws.length - 1].w));
    if (brk) { cur = { a: w.a, b: w.b, spk: w.spk, ws: [] }; cues.push(cur); }
    cur.ws.push({ w: w.w, a: w.a, b: w.b });
    cur.b = Math.max(cur.b, w.b);
  }
  return cues.map((c) => ({ a: c.a, b: Math.max(c.b, c.a + 0.05), text: c.ws.map((w) => w.w).join(" "), spk: c.spk, ws: c.ws }));
}

/**
 * A transcript saved as JSON by a transcription tool or service: lines (segments, utterances) or single words, each
 * with a start time, somewhere inside. The finest timing found is used: words when there are words.
 * -> cues, or null when the text isn't JSON at all
 */
function parseJsonTranscript(text) {
  let root;
  try { root = JSON.parse(text); } catch { return null; }
  const START = ["start", "start_time", "startTime", "begin", "from", "ts", "start_ts", "startMs", "start_ms", "startSeconds", "start_seconds", "offset"];
  const END = ["end", "end_time", "endTime", "to", "end_ts", "endMs", "end_ms", "endSeconds", "end_seconds", "stop"];
  const TEXT = ["punctuated_word", "text", "word", "content", "transcript", "value", "sentence", "utterance"];
  const SPK = ["speaker", "speaker_label", "speakerLabel", "speaker_name", "speakerName", "speakerId", "speaker_id", "spk"];
  const NEST = ["timestamps", "offsets", "timing", "time"];
  // a time: seconds, "1.5s", "00:01:02,500", or milliseconds (a key ending in ms, offsets in whole numbers)
  const timeOf = (o, keys) => {
    for (const k of keys) {
      if (!(k in o)) continue;
      let v = o[k];
      if (typeof v === "string") {
        const t = v.trim();
        if (/^-?\d+(\.\d+)?s?$/.test(t)) v = parseFloat(t);
        else { const p = parseTs(t); if (p !== null) return { v: p, unit: "s", k }; continue; }
      }
      if (typeof v === "number" && Number.isFinite(v)) return { v, unit: /ms$/i.test(k) ? "ms" : "?", k };
    }
    for (const n of NEST) if (o[n] && typeof o[n] === "object" && !Array.isArray(o[n])) { const r = timeOf(o[n], keys); if (r) return { ...r, unit: n === "offsets" && r.unit === "?" ? "ms" : r.unit }; }
    return null;
  };
  const textOf = (o) => {
    for (const k of TEXT) if (typeof o[k] === "string") return o[k];
    const alt = Array.isArray(o.alternatives) ? o.alternatives[0] : null;
    if (alt && typeof alt === "object") for (const k of TEXT) if (typeof alt[k] === "string") return alt[k];
    return null;
  };
  const spkOf = (o) => { for (const k of SPK) if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k]; return undefined; };
  // every list of things with some text, by where it sits ("segments[]" apart from "segments[].words[]")
  const groups = new Map();
  const walk = (x, path, spk) => {
    if (Array.isArray(x)) {
      const items = [];
      for (const el of x) {
        if (!el || typeof el !== "object" || Array.isArray(el)) continue;
        const t = textOf(el);
        if (t !== null) items.push({ t, a: timeOf(el, START), b: timeOf(el, END), spk: spkOf(el) ?? spk });
      }
      if (items.some((i) => i.a)) { const g = groups.get(path) || []; g.push(items); groups.set(path, g); }
      for (const el of x) if (el && typeof el === "object") walk(el, path + "[]", (!Array.isArray(el) && spkOf(el)) ?? spk);
      return;
    }
    if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) if (v && typeof v === "object") walk(v, `${path}.${k}`, spk);
  };
  walk(root, "", undefined);
  // the finest timing: the list with the most timed entries
  let best = null, bestN = 0;
  for (const [path, lists] of groups) {
    const n = lists.reduce((s, l) => s + l.filter((i) => i.a).length, 0);
    if (n > bestN || (n === bestN && path.length > best.length)) { best = path; bestN = n; }
  }
  if (!bestN) return [];
  const items = groups.get(best).flat();
  // seconds or milliseconds: unmarked whole numbers are milliseconds when words or lines last 50 or more of them
  const unk = items.flatMap((i) => [i.a, i.b]).filter((t) => t && t.unit === "?");
  let ms = false;
  if (unk.length && unk.every((t) => Number.isInteger(t.v))) {
    const lens = items.filter((i) => i.a && i.b).map((i) => i.b.v - i.a.v);
    const steps = items.filter((i) => i.a).map((i) => i.a.v).sort((x, y) => x - y).map((v, k, A) => (k ? v - A[k - 1] : null)).filter((v) => v > 0);
    const med = (A) => (A.length ? [...A].sort((x, y) => x - y)[A.length >> 1] : 0);
    ms = (lens.length ? med(lens) : med(steps)) >= 50;
  }
  const sec = (t) => (!t ? null : t.unit === "ms" || (t.unit === "?" && ms) ? t.v / 1000 : t.v);
  const name = (v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === "number") return `Speaker ${v + 1}`;
    const s = String(v).trim();
    const z = s.match(/^(?:spk|speaker)_(\d+)$/i);                 // SPEAKER_00, spk_0
    if (z) return `Speaker ${parseInt(z[1]) + 1}`;
    return /^[A-Z]$/i.test(s) ? `Speaker ${s.toUpperCase()}` : s || null;
  };
  // in order; a piece with no time sticks to the word before when it's punctuation, else it's timed between its
  // neighbours
  const entries = [];
  for (const it of items) {
    const t = it.t.trim();
    if (!t) continue;
    const a = sec(it.a);
    if (a === null && !/[\p{L}\p{N}]/u.test(t)) { if (entries.length) entries[entries.length - 1].w += t; continue; }
    entries.push({ w: t, a, b: sec(it.b), spk: name(it.spk) });
  }
  entries.forEach((e, k) => {
    if (e.a !== null) return;
    const prev = entries.slice(0, k).reverse().find((x) => x.a !== null);
    const next = entries.slice(k + 1).find((x) => x.a !== null);
    e.a = prev ? Math.max(prev.a, prev.b ?? prev.a) : next ? Math.max(0, next.a - 0.3) : 0;
    e.b = next ? Math.max(e.a, next.a) : e.a + 0.3;
  });
  entries.sort((p, q) => p.a - q.a);
  // missing ends: up to the next start (a few seconds at most)
  entries.forEach((e, k) => {
    const est = e.a + Math.max(0.3, tokenize(e.w).length * 0.45), next = entries[k + 1]?.a;
    if (!(e.b > e.a)) e.b = next > e.a ? Math.min(next, est) : est;
  });
  const out = entries.map((e) => ({ ...e, w: cleanText(e.w) })).filter((e) => e.w);
  const wordLevel = out.length && out.filter((e) => tokenize(e.w).length <= 1).length >= out.length * 0.8;
  if (wordLevel) return wordsToCues(out);
  return out.map((e) => ({ a: e.a, b: Math.max(e.b, e.a + 0.05), text: e.w, spk: e.spk }));
}

/** a speaker's name as transcripts write it: one to four capitalized words ("Sam Porter", "Speaker 2", "Dr. Jo Lane") */
const nameLike = (s) => {
  const t = s.replace(/:$/, "").trim();
  if (!t || t.length > 40 || /[.?!,;]$/.test(t)) return false;
  const ws = t.split(/\s+/);
  return ws.length <= 4 && ws.every((w) => /^[\p{Lu}\d][\p{L}\d'’.-]*$/u.test(w));
};

/**
 * A plain-text transcript with times in it, the way transcription tools write them:
 *   "Sam Porter (00:01:23): text", "[00:01:23] Sam: text", "Sam Porter  1:23" with the text on the next lines, or a
 *   name on a line of its own above the time. Each time starts a line that runs to the next time.
 */
function parseTimedText(text) {
  const STAMP = /^(.{0,40}?)[[(]?\b((?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\b[\])]?[:\s–-]*(.*)$/;
  const stampOf = (l) => {
    const m = l.match(STAMP);
    if (!m) return null;
    const before = m[1].replace(/[\s:|([–-]+$/, "").trim();
    if (before && !nameLike(before)) return null;                 // a time inside a sentence
    return { a: parseTs(m[2]), spk: before.replace(/:$/, "") || null, rest: m[3].trim() };
  };
  const L = text.split("\n").map((x) => x.trim()).filter(Boolean);
  const rows = [];
  let who = null;
  for (let i = 0; i < L.length; i++) {
    const st = stampOf(L[i]);
    if (st) { rows.push({ a: st.a, spk: st.spk || who, lines: st.rest ? [st.rest] : [] }); who = null; continue; }
    const nx = i + 1 < L.length ? stampOf(L[i + 1]) : null;
    if (nx && !nx.spk && nameLike(L[i])) { who = L[i].replace(/:$/, "").trim(); continue; }
    if (rows.length) rows[rows.length - 1].lines.push(L[i]);
  }
  const times = rows.filter((r) => r.a !== null);
  if (times.length < 2) return [];
  let back = 0;
  for (let k = 1; k < times.length; k++) if (times[k].a < times[k - 1].a) back++;
  if (back > times.length * 0.1) return [];                       // times out of order: not a transcript
  // a list of chapters or show notes has a few words now and then; people talk about two words a second
  const nWords = times.reduce((n, r) => n + tokenize(r.lines.join(" ")).length, 0);
  const span = times[times.length - 1].a - times[0].a;
  if (nWords < 20 || nWords < span * 0.5) return [];
  const cues = [];
  times.forEach((r, k) => {
    let body = r.lines.join(" "), spk = r.spk;
    const pm = !spk && body.match(/^([A-Z][\w.'-]*(?: [A-Z][\w.'-]*){0,2}|Speaker \d+):\s+/);   // "[00:01:23] Sam: text"
    if (pm) { spk = pm[1]; body = body.slice(pm[0].length); }
    body = cleanText(body);
    if (!body) return;
    const next = times[k + 1]?.a, guess = r.a + Math.max(1, tokenize(body).length * 0.4);
    cues.push({ a: r.a, b: next > r.a ? next : guess, text: body, spk: spk || null });
  });
  return cues;
}

/** "Dialogue: 0,0:00:01.00,0:00:04.00,Default,Name,0,0,0,,Text" lines, in the order the Format line gives */
function parseAss(text) {
  const fm = text.match(/^Format:\s*(.*Text.*)$/im);
  const cols = (fm ? fm[1] : "Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text").split(",").map((c) => c.trim().toLowerCase());
  const at = (k) => cols.indexOf(k);
  const cues = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^Dialogue:\s*(.*)$/);
    if (!m) continue;
    const f = m[1].split(",");
    const body = f.slice(cols.length - 1).join(",");
    const a = parseTs(f[at("start")] + "0"), b = parseTs(f[at("end")] + "0");
    if (a === null || b === null) continue;
    const t = cleanText(body.replace(/\\[Nn]/g, " "));
    if (t) cues.push({ a, b: Math.max(b, a + 0.05), text: t, spk: at("name") >= 0 ? (f[at("name")] || "").trim() || null : null });
  }
  return cues.sort((p, q) => p.a - q.a);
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

/**
 * cues -> words, each line's time shared out by word weight (the speakers come from the mics, see timing.js). Lines
 * that came with their own word times (ws) keep them.
 */
export function cuesToWords(cues) {
  const words = [];
  let floor = 0;
  for (const c of cues) {
    if (c.ws?.length) {
      for (const x of c.ws) {
        const toks = tokenize(x.w);
        const a = Math.max(x.a, floor), b = Math.max(x.b, a + 0.02 * toks.length);
        const ws = toks.map(wordWeight), tot = ws.reduce((p, q) => p + q, 0) || 1;
        let acc = 0;
        toks.forEach((w, k) => {
          const s = a + ((b - a) * acc) / tot;
          acc += ws[k];
          words.push({ w, s: r3(s), e: r3(a + ((b - a) * acc) / tot), c: c.i, src: "word" });
        });
        floor = a;
      }
      floor = Math.max(floor, words.length ? words[words.length - 1].s : 0);
      continue;
    }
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
    if (w.src === "word") { delete w._ref; matched++; continue; }    // timed word by word already: kept
    w.s = r3(r.s); w.e = r3(Math.max(r.e, r.s + 0.03)); w.src = "ref"; matched++;
    delete w._ref;
  }
  const fixed = (w) => w.src === "ref" || w.src === "word";
  let k = 0;
  while (k < words.length) {
    if (fixed(words[k])) { k++; continue; }
    let j = k;
    while (j < words.length && !fixed(words[j])) j++;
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
