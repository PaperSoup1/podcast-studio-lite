// Simple captions: built from the kept words (spelling fixes applied), shown over the video with the
// current word lit up, exported as .srt for the edited timeline (or the original one).
import { h, lowerBound } from "./util.js";
import { toSRT } from "./srt.js";

export const CAPTION_DEFAULTS = { on: true, size: "m", pos: "bottom", upper: false, hi: "yellow", box: true, maxChars: 32, lines: 1 };

/**
 * kept words -> caption groups [{a, b, items:[{i, text, s, e}]}] (raw times).
 * Breaks at sentence ends, long pauses, speaker changes and cuts, and when a line gets too long.
 */
export function captionGroups(words, fixMap, states, map, { maxChars = 32, lines = 1, maxDur = 3.5, pause = 0.6 } = {}) {
  const limit = maxChars * lines;
  const groups = [];
  let cur = null, len = 0;
  const flush = () => { if (cur?.items.length) groups.push(cur); cur = null; len = 0; };
  for (let i = 0; i < words.length; i++) {
    if (states && states[i] === 1) { flush(); continue; }               // cut words never show
    const f = fixMap?.get(i);
    const text = f ? f.to : words[i].w;
    const i1 = f ? f.i1 : i;
    const s = words[i].s, e = words[i1].e;
    if (cur) {
      const last = cur.items[cur.items.length - 1];
      const gap = s - last.e;
      const joinCut = map && map.segAt(last.e - 0.001) !== map.segAt(s + 0.001);
      const sentence = /[.!?]["')\]]*$/.test(last.text);
      if (gap > pause || len + 1 + text.length > limit || e - cur.a > maxDur || words[i].spk !== cur.spk || (sentence && len > limit * 0.45) || (joinCut && gap > 0.25)) flush();
    }
    if (!cur) cur = { a: s, b: e, spk: words[i].spk, items: [] };
    cur.items.push({ i, text, s, e });
    cur.b = e;
    len += (cur.items.length > 1 ? 1 : 0) + text.length;
    if (f) i = f.i1;
  }
  flush();
  // hold each caption until the next one (or a short tail), so they don't flicker
  for (let k = 0; k < groups.length; k++) {
    const next = groups[k + 1];
    groups[k].hold = next ? Math.min(next.a, groups[k].b + 0.7) : groups[k].b + 0.7;
  }
  return groups;
}

/** wrap a caption's words into at most `lines` lines */
export function wrapLines(items, maxChars, lines) {
  if (lines <= 1) return [items];
  const total = items.reduce((s, x) => s + x.text.length + 1, 0);
  if (total <= maxChars) return [items];
  const target = total / 2;
  let acc = 0, cut = 1;
  for (let k = 0; k < items.length; k++) { acc += items[k].text.length + 1; if (acc >= target) { cut = k + 1; break; } }
  return [items.slice(0, cut), items.slice(cut)];
}

export class Captions {
  constructor(app) {
    this.app = app;
    this.style = { ...CAPTION_DEFAULTS, ...(JSON.parse(localStorage.getItem("psl.captions") || "{}")) };
    this.el = h("div.captions");
    this.groups = [];
    this.shown = -1;
    this.applyStyle();
  }

  rebuild() {
    const A = this.app;
    const W = A.words();
    this.groups = W.length ? captionGroups(W, A.fixMap(), A.wordStates, A.map, { maxChars: this.style.maxChars, lines: this.style.lines }) : [];
    this.shown = -2;
  }

  setStyle(patch, via = "captions") {
    Object.assign(this.style, patch);
    localStorage.setItem("psl.captions", JSON.stringify(this.style));
    this.applyStyle();
    if ("maxChars" in patch || "lines" in patch) this.rebuild();
    this.shown = -2;
    this.app.log("captions-style", { ...patch, via });
    this.app.ccBtn?.classList.toggle("on", !!this.style.on);
  }

  applyStyle() {
    const s = this.style;
    this.el.className = `captions size-${s.size} pos-${s.pos} hi-${s.hi}${s.upper ? " upper" : ""}${s.box ? " box" : ""}${s.on ? "" : " hidden"}`;
  }

  /** every animation frame */
  frame(raw) {
    if (!this.style.on || !this.groups.length) { if (this.shown !== -1) { this.el.replaceChildren(); this.shown = -1; } return; }
    const k = lowerBound(this.groups, (g) => g.hold > raw);
    const g = this.groups[k];
    const idx = g && raw >= g.a - 0.05 ? k : -1;
    if (idx !== this.shown) {
      this.shown = idx;
      this.el.replaceChildren();
      if (idx >= 0) {
        for (const line of wrapLines(g.items, this.style.maxChars, this.style.lines)) {
          this.el.append(h("div.cap-line", line.map((it, j) => [j ? " " : null, h("span.cap-w", { "data-i": it.i }, it.text)])));
        }
        this.spans = [...this.el.querySelectorAll(".cap-w")];
      }
    }
    if (idx >= 0 && this.style.hi !== "none") {
      for (const sp of this.spans) {
        const it = g.items.find((x) => String(x.i) === sp.dataset.i);
        sp.classList.toggle("now", !!it && raw >= it.s - 0.03 && raw < Math.max(it.e, it.s + 0.12));
        sp.classList.toggle("said", !!it && raw >= Math.max(it.e, it.s + 0.12));
      }
    }
  }

  /** .srt text; timeline "edit" maps times through the cuts */
  srt(timeline = "edit") {
    const A = this.app;
    const map = A.map;
    const ev = [];
    for (const g of this.groups) {
      let a = g.a, b = Math.max(g.b, g.a + 0.4);
      if (timeline === "edit") { a = map.rawToOutClamped(a); b = map.rawToOutClamped(b); }
      if (b - a < 0.2) b = a + 0.2;
      const lines = wrapLines(g.items, this.style.maxChars, this.style.lines).map((l) => l.map((x) => x.text).join(" "));
      ev.push({ a, b, text: (this.style.upper ? lines.map((l) => l.toUpperCase()) : lines).join("\n") });
    }
    for (let k = 1; k < ev.length; k++) if (ev[k].a < ev[k - 1].b) ev[k - 1].b = Math.max(ev[k - 1].a + 0.05, ev[k].a);
    return toSRT(ev);
  }

  settingsMenu(anchor) {
    const s = this.style;
    const row = (label, key, opts) => h("div.cap-row", h("span", label), h("div.segs", opts.map(([v, l]) => h("button.seg" + (s[key] === v ? ".on" : ""), { onclick: () => { this.setStyle({ [key]: v }); pop.replaceWith(this.settingsMenu(anchor)); } }, l))));
    const pop = h("div.cap-settings",
      h("div.cap-row", h("span", "Show captions"), h("button.toggle" + (s.on ? ".on" : ""), { onclick: () => { this.setStyle({ on: !s.on }); pop.replaceWith(this.settingsMenu(anchor)); } }, s.on ? "On" : "Off")),
      row("Size", "size", [["s", "S"], ["m", "M"], ["l", "L"], ["xl", "XL"]]),
      row("Where", "pos", [["top", "Top"], ["middle", "Middle"], ["bottom", "Bottom"]]),
      row("Highlight", "hi", [["none", "None"], ["yellow", "Yellow"], ["green", "Green"], ["blue", "Blue"]]),
      row("Lines", "lines", [[1, "1"], [2, "2"]]),
      row("Length", "maxChars", [[20, "Short"], [32, "Medium"], [44, "Long"]]),
      row("Letters", "upper", [[false, "Normal"], [true, "CAPS"]]),
      row("Background", "box", [[true, "Box"], [false, "Shadow"]]),
      h("p.dim.small", "Spelling: fix a word in the transcript (double-click it) and the caption follows."));
    return pop;
  }
}

