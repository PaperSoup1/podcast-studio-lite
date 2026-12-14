// Simple captions: built from the kept words (spelling fixes applied), shown over the video with the
// current word lit up, exported as .srt for the edited timeline (or the original one).
import { h, lowerBound } from "./util.js";
import { toSRT } from "./srt.js";

export const CAPTION_DEFAULTS = { on: true, size: "m", pos: "bottom", upper: false, hi: "yellow", box: true, maxChars: 32, lines: 1 };

// ---------------------------------------------------------------- any language
// Arabic / Hebrew words read right to left, Chinese / Japanese / Thai have no spaces between words, Chinese / Japanese /
// Korean characters are twice as wide as Latin letters. A line's direction comes from its sentence, not its first word
// (an English sentence that wraps onto Arabic words stays left to right).
const RTL = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const NOSPACE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
const CJK_PUNCT = /^[，。！？、：；」』）]/u;
/** "rtl", "ltr", or null for a word without letters (numbers, punctuation) */
export const wordDir = (t) => (RTL.test(t) ? "rtl" : /\p{L}/u.test(t) ? "ltr" : null);
/** what goes between two caption words: nothing inside Chinese / Japanese / Thai or before CJK punctuation, else a space */
export function gap(a, b) {
  if (a == null) return "";
  if (CJK_PUNCT.test(b)) return "";
  const la = [...a].pop() || "", fb = [...b][0] || "";
  return NOSPACE.test(la) && NOSPACE.test(fb) ? "" : " ";
}
export const joinWords = (ts) => ts.map((t, k) => gap(k ? ts[k - 1] : null, t) + t).join("");
/** width in Latin letters (a Chinese / Japanese / Korean character counts 2) */
export const dispLen = (t) => { let n = 0; for (const c of t) n += WIDE.test(c) ? 2 : 1; return n; };
/** a line's reading direction from the words of its sentence: more right-to-left words -> "rtl"; a tie -> the first */
export function baseDir(texts) {
  let r = 0, l = 0, first = null;
  for (const t of texts) { const d = wordDir(t); if (!d) continue; if (d === "rtl") r++; else l++; first ||= d; }
  return r === l ? first || "ltr" : r > l ? "rtl" : "ltr";
}
/** the order a line's words are drawn in, left to right: the Unicode bidi rule at word level (runs of the other
 *  direction reversed; numbers and punctuation follow the words around them) */
export function visualOrder(texts, base) {
  const n = texts.length, dirs = texts.map(wordDir), lv = new Array(n);
  for (let k = 0; k < n; k++) {
    let d = dirs[k];
    if (!d) {
      let p = k - 1; while (p >= 0 && !dirs[p]) p--;
      let q = k + 1; while (q < n && !dirs[q]) q++;
      const dp = p >= 0 ? dirs[p] : base, dq = q < n ? dirs[q] : base;
      d = dp === dq ? dp : base;
    }
    lv[k] = base === "rtl" ? (d === "rtl" ? 1 : 2) : d === "rtl" ? 1 : 0;
  }
  const ord = [...Array(n).keys()];
  for (let L = Math.max(0, ...lv); L >= 1; L--) {
    for (let k = 0; k < n; ) {
      if (lv[ord[k]] < L) { k++; continue; }
      let j = k; while (j < n && lv[ord[j]] >= L) j++;
      ord.splice(k, j - k, ...ord.slice(k, j).reverse()); k = j;
    }
  }
  return ord;
}
/** a direction mark for a text line with right-to-left words (.srt players take the first letter's direction), else "" */
export const dirMark = (texts, contextTexts) => (texts.some((t) => RTL.test(t)) ? (baseDir(contextTexts) === "rtl" ? "\u200f" : "\u200e") : "");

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
      const sentence = /[.!?。？！؟]["')\]」』]*$/u.test(last.text);
      if (gap > pause || len + (gapText(last.text, text) ? 1 : 0) + dispLen(text) > limit || e - cur.a > maxDur || words[i].spk !== cur.spk || (sentence && len > limit * 0.45) || (joinCut && gap > 0.25)) flush();
    }
    if (!cur) cur = { a: s, b: e, spk: words[i].spk, items: [] };
    const prevText = cur.items.length ? cur.items[cur.items.length - 1].text : null;
    cur.items.push({ i, text, s, e });
    cur.b = e;
    len += (prevText != null && gapText(prevText, text) ? 1 : 0) + dispLen(text);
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

const gapText = (a, b) => gap(a, b) !== "";

/** wrap a caption's words into at most `lines` lines */
export function wrapLines(items, maxChars, lines) {
  if (lines <= 1) return [items];
  const total = items.reduce((s, x) => s + dispLen(x.text) + 1, 0);
  if (total <= maxChars) return [items];
  const target = total / 2;
  let acc = 0, cut = 1;
  for (let k = 0; k < items.length; k++) { acc += dispLen(items[k].text) + 1; if (acc >= target) { cut = k + 1; break; } }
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
        const dir = baseDir(g.items.map((x) => x.text));          // the browser orders the words; the line's direction is ours
        for (const line of wrapLines(g.items, this.style.maxChars, this.style.lines)) {
          this.el.append(h("div.cap-line", { dir }, line.map((it, j) => [j ? gap(line[j - 1].text, it.text) || null : null, h("span.cap-w", { "data-i": it.i }, it.text)])));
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
      const ctx = g.items.map((x) => x.text);
      const lines = wrapLines(g.items, this.style.maxChars, this.style.lines).map((l) => dirMark(l.map((x) => x.text), ctx) + joinWords(l.map((x) => x.text)));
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

