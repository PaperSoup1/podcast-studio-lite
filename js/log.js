// The edit history: every edit, fine-tune, play, fix and decision as a timestamped event, plus which parts of
// the episode were played. Saved with the project and written into the project file.
import { mergeIntervals, intervalsLength } from "./util.js";
export { APP_VERSION } from "./version.js";

export const LOG_FORMAT = "podcast-studio-lite/edit-log";
export const LOG_VERSION = 1;

/** round every float in a (small) event payload to ms precision so logs stay compact */
function tidy(v, depth = 0) {
  if (typeof v === "number") return Number.isInteger(v) ? v : Math.round(v * 1000) / 1000;
  if (depth > 4 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => tidy(x, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k] = tidy(x, depth + 1);
  return o;
}

export class Recorder {
  constructor(saved) {
    this.events = saved?.events || [];
    this.sessions = saved?.sessions || [];
    this.listened = saved?.listened || [];
    this.listenedEdit = saved?.listenedEdit || [];
    this.session = { i: this.sessions.length, start: Date.now(), end: Date.now(), n: 0, ua: navigator.userAgent, screen: `${screen.width}x${screen.height}`, win: `${innerWidth}x${innerHeight}` };
    this.sessions.push(this.session);
    this.t0 = performance.now();
    // histories saved by early builds may carry a transcript name where the time belongs
    for (const e of this.events) if (typeof e.t !== "number") { e.tr ??= e.t; e.t = null; }
  }

  now() { return Math.round(performance.now() - this.t0); }

  add(k, data = {}) {
    const d = tidy(data);
    // s / t / k belong to the envelope (sitting, ms since it started, kind). A payload's own "t" or "s" would
    // silently replace them, so they're kept under other names instead.
    if ("t" in d) { d.tr ??= d.t; delete d.t; }
    if ("s" in d) { d.ws ??= d.s; delete d.s; }
    if ("k" in d) { d.kind ??= d.k; delete d.k; }
    const e = { s: this.session.i, t: this.now(), k, ...d };
    this.events.push(e);
    this.session.end = Date.now();
    this.session.n++;
    return e;
  }

  /** one stretch of listening, already split by the app into exact original-time and edited-time intervals */
  addHeard(raws, outs) {
    for (const [a, b] of raws) if (b - a > 0.05) this.listened.push([+a.toFixed(2), +b.toFixed(2)]);
    for (const [a, b] of outs) if (b - a > 0.05) this.listenedEdit.push([+a.toFixed(2), +b.toFixed(2)]);
    if (this.listened.length > 400) this.listened = mergeIntervals(this.listened, 0.3);
    if (this.listenedEdit.length > 400) this.listenedEdit = mergeIntervals(this.listenedEdit, 0.3);
  }

  listenedMerged() { return mergeIntervals(this.listened, 0.3); }
  listenedEditMerged() { return mergeIntervals(this.listenedEdit, 0.3); }
  listenedSeconds() { return intervalsLength(this.listenedMerged()); }

  /** time spent working: gaps between events capped at 90 s (+ the playing time already inside) */
  activeSeconds() {
    let tot = 0;
    for (const s of this.sessions) {
      const ev = this.events.filter((e) => e.s === s.i);
      for (let k = 1; k < ev.length; k++) {
        const d = (ev[k].t - ev[k - 1].t) / 1000;
        if (Number.isFinite(d) && d > 0) tot += Math.min(90, d);
      }
    }
    return tot;
  }

  toJSON() {
    return { events: this.events, sessions: this.sessions, listened: this.listenedMerged(), listenedEdit: this.listenedEditMerged() };
  }
}
