// The edit itself: cuts (remove time from every track), mic mutes (silence one track), spelling fixes,
// cameras (one setting for the whole video plus parts chosen by hand), splits, notes and suggestion decisions.
// Plain data + pure functions (unit-tested).
import { uid, clamp, r3, lowerBound } from "./util.js";

export const TOUCH = 0.004;        // cuts closer than this are merged into one
export const MIN_CUT = 0.004;

export function emptyEdit() {
  return { cuts: [], mutes: [], fixes: [], cams: [], camMode: "auto", splits: [], notes: [], sugg: {} };
}

const byA = (p, q) => p.a - q.a;

/**
 * Add a cut [a,b]. Overlapping / touching cuts are merged into it.
 * meta: {via, src:{t,i0,i1}, sid, reason, xf, words}
 * -> {cut, merged:[old cuts]} or null if too short
 */
export function addCut(edit, a, b, meta = {}, duration = Infinity) {
  a = clamp(a, 0, duration); b = clamp(b, 0, duration);
  if (b - a < MIN_CUT) return null;
  const touching = edit.cuts.filter((c) => c.b >= a - TOUCH && c.a <= b + TOUCH);
  let na = a, nb = b, autoA = a, autoB = b;
  for (const c of touching) {
    if (c.a < na) { na = c.a; autoA = c.auto ? c.auto.a : c.a; }
    if (c.b > nb) { nb = c.b; autoB = c.auto ? c.auto.b : c.b; }
  }
  const cut = {
    id: uid("c"), a: r3(na), b: r3(nb), via: meta.via || "timeline", at: Date.now(),
    auto: { a: r3(autoA), b: r3(autoB) }, xf: meta.xf ?? 10, n: 0,
  };
  if (meta.src) cut.src = meta.src;
  if (meta.sid) cut.sid = meta.sid;
  if (meta.reason) cut.reason = meta.reason;
  if (touching.length) cut.merged = touching.map((c) => c.id);
  edit.cuts = edit.cuts.filter((c) => !touching.includes(c)).concat(cut).sort(byA);
  return { cut, merged: touching };
}

/** Bring back [a,b]: cuts inside it are removed, cuts crossing it are trimmed or split. */
export function restoreRange(edit, a, b) {
  const res = { removed: [], trimmed: [], split: [] };
  const keep = [];
  for (const c of edit.cuts) {
    if (c.b <= a || c.a >= b) { keep.push(c); continue; }
    if (c.a >= a && c.b <= b) { res.removed.push(c); continue; }
    if (c.a < a && c.b > b) {                  // restoring the middle of a cut -> two cuts
      const right = { ...c, id: uid("c"), a: r3(b), auto: c.auto ? { a: r3(b), b: c.auto.b } : undefined, splitFrom: c.id, n: 0, at: Date.now() };
      res.split.push({ id: c.id, from: { a: c.a, b: c.b }, left: { a: c.a, b: r3(a) }, right: right.id });
      const left = { ...c, b: r3(a) };
      if (left.auto) left.auto = { a: left.auto.a, b: r3(a) };
      if (left.b - left.a >= MIN_CUT) keep.push(left);
      if (right.b - right.a >= MIN_CUT) keep.push(right);
      continue;
    }
    const t = { ...c };
    if (c.a < a) t.b = r3(a); else t.a = r3(b);
    res.trimmed.push({ id: c.id, from: { a: c.a, b: c.b }, to: { a: t.a, b: t.b } });
    if (t.b - t.a >= MIN_CUT) keep.push(t); else res.removed.push(c);
  }
  edit.cuts = keep.sort(byA);
  return res;
}

export function removeCut(edit, id) {
  const c = edit.cuts.find((x) => x.id === id);
  if (c) edit.cuts = edit.cuts.filter((x) => x !== c);
  return c || null;
}

/** move one edge of a cut; it can't cross its neighbours or get shorter than MIN_CUT */
export function setCutEdge(edit, id, edge, t, duration = Infinity) {
  const i = edit.cuts.findIndex((c) => c.id === id);
  if (i < 0) return null;
  const c = edit.cuts[i];
  const prevB = i > 0 ? edit.cuts[i - 1].b + TOUCH : 0;
  const nextA = i < edit.cuts.length - 1 ? edit.cuts[i + 1].a - TOUCH : duration;
  const from = c[edge];
  const to = edge === "a" ? clamp(t, prevB, c.b - MIN_CUT) : clamp(t, c.a + MIN_CUT, nextA);
  c[edge] = r3(to);
  if (Math.abs(c[edge] - from) > 1e-6) c.n = (c.n || 0) + 1;
  return { from, to: c[edge] };
}

export function cutAt(edit, raw, tol = 0) {
  return edit.cuts.find((c) => raw >= c.a - tol && raw <= c.b + tol) || null;
}

// ---------------------------------------------------------------- mic mutes (one track only)

export function addMute(edit, track, a, b, meta = {}) {
  if (b - a < MIN_CUT) return null;
  const touching = edit.mutes.filter((m) => m.track === track && m.b >= a - TOUCH && m.a <= b + TOUCH);
  const m = {
    id: uid("mu"), track, a: r3(Math.min(a, ...touching.map((x) => x.a))), b: r3(Math.max(b, ...touching.map((x) => x.b))),
    via: meta.via || "timeline", at: Date.now(),
  };
  if (touching.length) m.merged = touching.map((x) => x.id);
  edit.mutes = edit.mutes.filter((x) => !touching.includes(x)).concat(m).sort(byA);
  return { mute: m, merged: touching };
}

export function unmuteRange(edit, track, a, b) {
  const res = { removed: [], trimmed: [] };
  const keep = [];
  for (const m of edit.mutes) {
    if ((track && m.track !== track) || m.b <= a || m.a >= b) { keep.push(m); continue; }
    if (m.a >= a && m.b <= b) { res.removed.push(m); continue; }
    if (m.a < a && m.b > b) {
      keep.push({ ...m, b: r3(a) }, { ...m, id: uid("mu"), a: r3(b) });
      res.trimmed.push({ id: m.id, from: { a: m.a, b: m.b }, to: { a: m.a, b: r3(a) } });
      continue;
    }
    const t = { ...m };
    if (m.a < a) t.b = r3(a); else t.a = r3(b);
    res.trimmed.push({ id: m.id, from: { a: m.a, b: m.b }, to: { a: t.a, b: t.b } });
    keep.push(t);
  }
  edit.mutes = keep.sort(byA);
  return res;
}

export function setMuteEdge(edit, id, edge, t) {
  const m = edit.mutes.find((x) => x.id === id);
  if (!m) return null;
  const from = m[edge];
  m[edge] = r3(edge === "a" ? Math.min(t, m.b - MIN_CUT) : Math.max(t, m.a + MIN_CUT));
  return { from, to: m[edge] };
}

// ---------------------------------------------------------------- spelling fixes (per transcript word range)

export function addFix(edit, fix) {
  const replaced = edit.fixes.filter((f) => f.t === fix.t && f.i0 <= fix.i1 && f.i1 >= fix.i0);
  const f = { id: uid("f"), at: Date.now(), ...fix };
  edit.fixes = edit.fixes.filter((x) => !replaced.includes(x)).concat(f).sort((p, q) => (p.t < q.t ? -1 : p.t > q.t ? 1 : p.i0 - q.i0));
  return { fix: f, replaced };
}
export function removeFix(edit, id) {
  const f = edit.fixes.find((x) => x.id === id);
  if (f) edit.fixes = edit.fixes.filter((x) => x !== f);
  return f || null;
}
/** fixes of one transcript, indexed by first word */
export function fixIndex(edit, t) {
  const m = new Map();
  for (const f of edit.fixes) if (f.t === t) m.set(f.i0, f);
  return m;
}

// ---------------------------------------------------------------- camera choices (overrides of the automatic switch)

/** cam: camera id, "both", or "auto" (= remove the override in [a,b]) */
/** camera for [a,b]: "auto" (whoever talks), "both", a camera id, or "default" (back to the whole-video setting) */
export function setCam(edit, a, b, cam) {
  const out = [];
  for (const c of edit.cams) {
    if (c.b <= a || c.a >= b) { out.push(c); continue; }
    if (c.a < a) out.push({ ...c, b: r3(a) });
    if (c.b > b) out.push({ ...c, id: uid("k"), a: r3(b) });
  }
  if (cam && cam !== "default") out.push({ id: uid("k"), a: r3(a), b: r3(b), cam, at: Date.now() });
  out.sort(byA);
  const merged = [];                                    // glue neighbours that show the same camera
  for (const c of out) {
    const l = merged[merged.length - 1];
    if (l && l.cam === c.cam && Math.abs(l.b - c.a) < 0.01) l.b = c.b; else merged.push({ ...c });
  }
  edit.cams = merged;
}

// ---------------------------------------------------------------- splits + notes

export function toggleSplit(edit, t) {
  const i = edit.splits.findIndex((x) => Math.abs(x - t) < 0.02);
  if (i >= 0) { edit.splits.splice(i, 1); return false; }
  edit.splits.push(r3(t)); edit.splits.sort((p, q) => p - q);
  return true;
}
/** the piece between splits / cuts around raw t (split twice, click the piece between, delete it) */
export function pieceAround(edit, t, duration) {
  const marks = [0, duration, ...edit.splits];
  for (const c of edit.cuts) marks.push(c.a, c.b);
  marks.sort((p, q) => p - q);
  const i = lowerBound(marks, (x) => x > t);
  return [marks[Math.max(0, i - 1)], marks[Math.min(marks.length - 1, i)]];
}

export function addNote(edit, t, text) {
  const n = { id: uid("n"), t: r3(t), text, at: Date.now() };
  edit.notes.push(n); edit.notes.sort((p, q) => p.t - q.t);
  return n;
}

// ---------------------------------------------------------------- text -> cut ranges

/**
 * Where a cut made from the transcript should go. Keeps a natural breath around the join:
 * up to `pad` seconds after the word before, and up to `pad` before the word after (half the gap if it's short).
 */
export function textCutRange(words, i0, i1, { padBefore = 0.15, padAfter = 0.15, duration = Infinity } = {}) {
  const first = words[i0], last = words[i1];
  const prev = i0 > 0 ? words[i0 - 1] : null, next = i1 + 1 < words.length ? words[i1 + 1] : null;
  let a, b;
  if (prev) {
    const gap = Math.max(0, first.s - prev.e);
    a = prev.e + Math.min(gap * 0.5, padBefore);
  } else a = Math.max(0, first.s - 0.02);
  if (next) {
    const gap = Math.max(0, next.s - last.e);
    b = next.s - Math.min(gap * 0.5, padAfter);
  } else b = Math.min(duration, last.e + 0.05);
  if (b <= a) { a = first.s; b = Math.max(last.e, first.s + 0.02); }
  return [r3(a), r3(b)];
}

/** shorten the pause between word i and i+1 down to `keep` seconds (split around the middle) */
export function pauseCutRange(words, i, keep = 0.35) {
  const w = words[i], n = words[i + 1];
  const gap = n.s - w.e;
  if (gap <= keep + 0.05) return null;
  const k = keep / 2;
  return [r3(w.e + k), r3(n.s - k)];
}

/**
 * Per-word state against the cuts: 0 kept, 1 cut (mostly inside a cut), 2 partly cut.
 * words and cuts are both sorted by time -> one sweep.
 */
export function wordCutStates(words, cuts) {
  const st = new Uint8Array(words.length);
  let j = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const s = w.s, e = Math.max(w.e, w.s + 0.02);
    while (j < cuts.length && cuts[j].b <= s) j++;
    let ov = 0;
    for (let k = j; k < cuts.length && cuts[k].a < e; k++) ov += Math.max(0, Math.min(e, cuts[k].b) - Math.max(s, cuts[k].a));
    const f = ov / (e - s);
    st[i] = f >= 0.6 ? 1 : f > 0.12 ? 2 : 0;
  }
  return st;
}

/** words (by index range) a cut covers in a transcript */
export function wordsInRange(words, a, b, minFrac = 0.5) {
  const out = [];
  const i0 = lowerBound(words, (w) => w.e > a);
  for (let i = i0; i < words.length && words[i].s < b; i++) {
    const w = words[i], e = Math.max(w.e, w.s + 0.02);
    if ((Math.min(b, e) - Math.max(a, w.s)) / (e - w.s) >= minFrac) out.push(i);
  }
  return out;
}

// ---------------------------------------------------------------- undo / redo (snapshots of the edit)

export class History {
  constructor(get, set, max = 300) { this.get = get; this.set = set; this.max = max; this.undoS = []; this.redoS = []; }
  /** call BEFORE changing the edit */
  push(label) {
    this.undoS.push({ label, snap: JSON.stringify(this.get()) });
    if (this.undoS.length > this.max) this.undoS.shift();
    this.redoS = [];
  }
  /** drop the last push (the action turned out to change nothing) */
  cancel() { this.undoS.pop(); }
  undo() {
    const u = this.undoS.pop();
    if (!u) return null;
    this.redoS.push({ label: u.label, snap: JSON.stringify(this.get()) });
    this.set(JSON.parse(u.snap));
    return u.label;
  }
  redo() {
    const r = this.redoS.pop();
    if (!r) return null;
    this.undoS.push({ label: r.label, snap: JSON.stringify(this.get()) });
    this.set(JSON.parse(r.snap));
    return r.label;
  }
  get canUndo() { return this.undoS.length > 0; }
  get canRedo() { return this.redoS.length > 0; }
  peekUndo() { return this.undoS[this.undoS.length - 1]?.label || ""; }
  peekRedo() { return this.redoS[this.redoS.length - 1]?.label || ""; }
}
