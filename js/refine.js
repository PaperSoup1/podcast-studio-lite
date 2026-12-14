// Fine-tune a cut: zoom in on both edges of one cut, move each edge by the millisecond (or by a frame),
// hear the join, pick the crossfade. Every move is kept in the project history, so the project file shows
// exactly where the edge ended up compared with where the words put it.
import { h, clamp, fmtTime, fmtDelta, fmtDur, lowerBound } from "./util.js";
import { icon } from "./icons.js";

const XF = [0, 5, 10, 20, 40];

export class RefinePanel {
  constructor(app, root) {
    this.app = app;
    this.root = root;
    this.cut = null;
    this.span = { a: 0.5, b: 0.5 };        // seconds shown each side of an edge
    this.active = "a";
    this.autoPlay = localStorage.getItem("psl.rfAuto") !== "0";
    this.loop = false;
    this.pcm = new Map();                  // key -> {t0, t1, data:[Float32Array per mic], pending}
    this.build();
  }

  get isOpen() { return !!this.cut; }

  /** the crossfade a cut plays with: its own, else the one for new cuts (Settings), as the engine does */
  xfOf(c) { return c?.xf ?? this.app.settings?.xf ?? 10; }

  build() {
    const A = this.app;
    this.title = h("div.rf-title");
    this.counter = h("span.rf-count");
    this.headInfo = h("span.rf-info");
    const nav = (d, ic, title) => h("button.icon.ghost", { title, "aria-label": title, onclick: () => this.step(d) }, icon(ic, 16));
    this.head = h("div.rf-head",
      h("span.rf-badge", icon("tune", 14), "Fine-tune cut"), this.counter, nav(-1, "chevLeft", "Previous cut (↑)"), nav(1, "chevRight", "Next cut (↓)"), this.headInfo,
      h("div.rf-spacer"),
      h("span.rf-explain.dim", "Move where the cut starts and ends until the join sounds natural."),
      h("button.icon.ghost.close", { title: "Close (Esc)", "aria-label": "Close", onclick: () => this.close("closed") }, icon("x", 16)));
    this.edgeA = this.makeEdge("a", "Cut starts", "sound stops here");
    this.edgeB = this.makeEdge("b", "Cut ends", "sound comes back here");
    this.joinC = h("canvas.rf-join-c");
    this.joinInfo = h("div.rf-join-info");
    this.joinC.addEventListener("pointerdown", (e) => {
      const r = this.joinC.getBoundingClientRect();
      const f = (e.clientX - r.left) / r.width;               // 0..1 across [a - S, a] + [b, b + S]
      const S = this.joinSpan();
      const c = this.cut; if (!c) return;
      const pieces = f < 0.5 ? [[c.a - S + f * 2 * S, c.a], [c.b, c.b + S]] : [[c.b + (f - 0.5) * 2 * S, c.b + S]];
      this.play("join-click", pieces);
    });
    this.xfBtns = XF.map((v) => h("button.seg", { onclick: () => this.setXf(v) }, v === 0 ? "none" : `${v} ms`));
    this.autoBtn = h("button.toggle" + (this.autoPlay ? ".on" : ""), { title: "Play the join by itself after every change", onclick: () => { this.autoPlay = !this.autoPlay; this.autoBtn.classList.toggle("on", this.autoPlay); localStorage.setItem("psl.rfAuto", this.autoPlay ? "1" : "0"); A.log("refine-autoplay", { on: this.autoPlay }); } }, "Auto-play");
    this.loopBtn = h("button.toggle", { title: "Keep repeating the playback", onclick: () => { this.loop = !this.loop; this.loopBtn.classList.toggle("on", this.loop); A.log("refine-loop", { on: this.loop }); } }, icon("loop", 14), h("span", "Loop"));
    const pb = (label, title, kind) => h("button.tool", { title, onclick: () => this.playKind(kind) }, icon("play", 12), h("span", label));
    this.middle = h("div.rf-join",
      h("div.rf-join-head", h("b", "The join"), h("span.dim", " · what's left before and after the cut, back to back")),
      this.joinC, this.joinInfo,
      h("div.rf-play",
        h("button.tool.primary-soft", { title: "Hear the result: a moment before, then the join (Space)", onclick: () => this.playKind("through") }, icon("play", 13), h("span", "Play through the cut")),
        h("div.rf-play2",
          pb("Original", "Hear it with nothing cut (O)", "original"),
          pb("Cut part", "Hear only the part that's cut out (X)", "removed"))),
      h("div.rf-opts", this.autoBtn, this.loopBtn),
      h("div.rf-xf", h("span.dim", "Crossfade at the join"), h("div.segs", this.xfBtns)));
    this.foot = h("div.rf-foot",
      h("span.dim.rf-keys", h("kbd", "←"), h("kbd", "→"), " move 5 ms · ", h("kbd", "⇧"), " a frame · ", h("kbd", "⌥"), " 1 ms · ", h("kbd", "Tab"), " other edge · ", h("kbd", "Space"), " play · ", h("kbd", "↵"), " done"),
      h("div.rf-spacer"),
      h("button", { title: "Put both edges back where the cut was first made", onclick: () => this.reset() }, icon("restore", 14), " Reset edges"),
      h("button.danger", { title: "Bring this part back (removes the cut)", onclick: () => this.removeCut() }, "Remove cut"),
      h("button.primary", { title: "Done (Enter)", onclick: () => this.close("done") }, "Done"));
    this.el = h("div.refine.hidden", this.head, h("div.rf-body", this.edgeA.box, this.middle, this.edgeB.box), this.foot);
    this.root.append(this.el);
    new ResizeObserver(() => this.draw()).observe(this.el);
  }

  makeEdge(edge, title, sub) {
    const c = h("canvas.rf-c");
    const val = h("span.rf-val");
    const moved = h("span.rf-moved");
    const nudge = (label, d, title_) => h("button.nudge", { title: title_, onclick: () => this.nudge(edge, d, "nudge") }, label);
    const frame = () => 1 / (this.app.fps || 25);
    const E = {
      edge, c, val, moved,
      box: h("div.rf-edge", { "data-edge": edge, onpointerdown: () => this.setActive(edge) },
        h("div.rf-edge-head", h("b", title), h("span.dim", ` · ${sub}`), h("div.rf-spacer"), val, moved),
        c,
        h("div.rf-nudges",
          h("button.nudge", { title: "1 video frame earlier", onclick: () => this.nudge(edge, -frame(), "nudge-frame") }, "−1 fr"),
          nudge("−5", -0.005, "5 ms earlier"), nudge("−1", -0.001, "1 ms earlier"),
          h("span.rf-ms", "ms"),
          nudge("+1", 0.001, "1 ms later"), nudge("+5", 0.005, "5 ms later"),
          h("button.nudge", { title: "1 video frame later", onclick: () => this.nudge(edge, frame(), "nudge-frame") }, "+1 fr"),
          h("div.rf-spacer"),
          h("button.nudge", { title: "Move to the quietest spot close by (a clean place to cut)", onclick: () => this.toQuiet(edge) }, "Quietest spot"),
          h("button.nudge", { title: "Move to the nearest edge of a word", onclick: () => this.toWord(edge) }, "Word edge"))),
    };
    this.bindEdgeCanvas(E);
    return E;
  }

  // ------------------------------------------------------------ open / close

  open(id, via = "?") {
    const A = this.app;
    const c = A.edit.cuts.find((x) => x.id === id);
    if (!c) return;
    if (this.cut && this.cut.id !== id) this.finish("switched");
    const first = !this.cut;
    this.cut = c;
    this.session = { id: c.id, via, at: performance.now(), a0: c.a, b0: c.b, xf0: this.xfOf(c), moves: 0, plays: 0, kinds: {} };
    A.refineCutId = c.id;
    this.span = { a: 0.5, b: 0.5 };
    this.active = "a";
    this.el.classList.remove("hidden");
    this.root.classList.add("refining");
    A.log("refine-open", { id: c.id, via, a: c.a, b: c.b, auto: c.auto, xf: this.xfOf(c), n: c.n || 0, cutVia: c.via, words: A.wordsText(c.a, c.b, 0.5) });
    this.refresh();
    if (first) A.timeline.showRange(c.a - 1, c.b + 1);
    A.seek(Math.max(0, c.a - 1.5), "refine");
    this.el.focus?.();
  }

  /** after any change of the edit (undo, merge, edge moves from the timeline...) */
  refresh() {
    const A = this.app;
    if (!this.cut) return;
    let c = A.edit.cuts.find((x) => x.id === this.cut.id);
    if (!c) c = A.edit.cuts.find((x) => x.b > this.cut.a && x.a < this.cut.b);       // merged / split by an undo
    if (!c) { this.close("cut-gone"); return; }
    if (c !== this.cut) { this.cut = c; A.refineCutId = c.id; }
    const i = A.edit.cuts.indexOf(c);
    this.counter.textContent = `${i + 1} of ${A.edit.cuts.length}`;
    // (a cut that came with a project file may say where it's from: its label)
    const how = c.label || { text: "made from the transcript", suggest: "a suggestion you cut", bulk: "from “Cut all fillers”", pause: "a pause you cut", piece: "a piece you split off" }[c.via] || "made on the timeline";
    this.headInfo.replaceChildren(h("b", `${fmtTime(c.a, { dec: 3 })} – ${fmtTime(c.b, { dec: 3 })}`), h("span.dim", ` · removes ${fmtDur(c.b - c.a)} · ${how}`));
    for (const b of this.xfBtns) b.classList.toggle("on", XF[this.xfBtns.indexOf(b)] === this.xfOf(c));
    this.edgeA.box.classList.toggle("active", this.active === "a");
    this.edgeB.box.classList.toggle("active", this.active === "b");
    for (const E of [this.edgeA, this.edgeB]) {
      E.val.textContent = fmtTime(c[E.edge], { dec: 3 });
      const auto = c.auto?.[E.edge];
      const d = auto === undefined ? 0 : c[E.edge] - auto;
      E.moved.textContent = Math.abs(d) >= 0.0005 ? ` ${Math.round(Math.abs(d) * 1000)} ms ${d > 0 ? "later" : "earlier"} than first made` : "";
    }
    this.draw();
  }

  finish(result) {
    const A = this.app, s = this.session, c = this.cut;
    if (!s) return;
    const cur = A.edit.cuts.find((x) => x.id === s.id) || c;
    A.log("refine-close", {
      id: s.id, result, secs: Math.round((performance.now() - s.at) / 100) / 10, moves: s.moves, plays: s.plays, kinds: s.kinds,
      from: { a: s.a0, b: s.b0, xf: s.xf0 }, to: cur ? { a: cur.a, b: cur.b, xf: this.xfOf(cur) } : null,
      da: cur ? Math.round((cur.a - s.a0) * 1000) : null, db: cur ? Math.round((cur.b - s.b0) * 1000) : null,
    });
    this.session = null;
  }

  close(result = "closed") {
    if (!this.cut) return;
    const A = this.app;
    this.finish(result);
    if (A.engine.preview?.tag?.startsWith("refine")) A.engine.pause();
    this.cut = null;
    A.refineCutId = null;
    this.el.classList.add("hidden");
    this.root.classList.remove("refining");
    A.timeline.requestDraw();
  }

  step(d) {
    const A = this.app;
    if (!this.cut) return;
    const i = A.edit.cuts.indexOf(this.cut);
    const n = A.edit.cuts[i + d];
    if (!n) { A.toast(d > 0 ? "That was the last cut." : "That was the first cut."); return; }
    this.finish(d > 0 ? "next" : "prev");
    this.cut = null;
    this.open(n.id, d > 0 ? "refine-next" : "refine-prev");
    A.timeline.showRange(n.a - 1, n.b + 1);
  }

  setActive(edge) {
    if (this.active === edge) return;
    this.active = edge;
    this.edgeA.box.classList.toggle("active", edge === "a");
    this.edgeB.box.classList.toggle("active", edge === "b");
  }

  // ------------------------------------------------------------ changes (all go through app.cmd -> history + log)

  move(edge, t, via) {
    const A = this.app, c = this.cut;
    if (!c) return;
    const from = c[edge];
    const r = A.cmd.cutEdgeSet(c.id, edge, t, via);
    if (!r || Math.abs(r.to - from) < 1e-6) return;
    this.session.moves++;
    this.refresh();
    if (this.autoPlay) this.playKind("through", { short: true, auto: true });
  }
  nudge(edge, d, via) { this.setActive(edge); if (this.cut) this.move(edge, this.cut[edge] + d, `refine-${via}`); }

  setXf(ms) {
    const A = this.app, c = this.cut;
    if (!c || this.xfOf(c) === ms) return;
    A.cmd.setXf(c.id, ms, "refine");
    this.refresh();
    if (this.autoPlay) this.playKind("through", { short: true, auto: true });
  }

  reset() {
    const A = this.app, c = this.cut;
    if (!c?.auto) return;
    A.cmd.resetCutEdges(c.id, "refine");
    this.refresh();
  }

  removeCut() {
    const A = this.app, c = this.cut;
    if (!c) return;
    this.finish("removed");
    const id = c.id;
    this.cut = null; A.refineCutId = null;
    this.el.classList.add("hidden"); this.root.classList.remove("refining");
    A.cmd.removeCut(id, "refine");
  }

  /** quietest 5 ms window within ±80 ms (all mics together), nearer spots preferred */
  async toQuiet(edge) {
    const c = this.cut;
    if (!c) return;
    this.setActive(edge);
    const t = c[edge], R = 0.08, win = 0.005, hop = 0.001;
    const sums = await this.energy(t - R - win, t + R + win, win, hop);
    if (!sums) return;
    let best = t, bv = Infinity;
    for (let k = 0; k < sums.length; k++) {
      const x = t - R - win / 2 + k * hop + win / 2;
      if (Math.abs(x - t) > R) continue;
      const v = sums[k] * (1 + Math.abs(x - t) / R * 0.6);
      if (v < bv) { bv = v; best = x; }
    }
    this.move(edge, best, "refine-quiet");
  }

  toWord(edge) {
    const A = this.app, c = this.cut, W = A.words();
    if (!c || !W.length) return;
    this.setActive(edge);
    const t = c[edge];
    let best = null, bd = 0.6;
    const i0 = Math.max(0, lowerBound(W, (w) => w.e > t - 0.6) - 1);
    for (let i = i0; i < W.length && W[i].s < t + 0.6; i++) {
      // the cut should start after a kept word ends, and end where the next kept word begins
      const x = edge === "a" ? W[i].e : W[i].s;
      const d = Math.abs(x - t);
      if (d > 0.0005 && d < bd) { bd = d; best = x; }
    }
    if (best === null) { A.toast("No word edge close by."); return; }
    this.move(edge, best, "refine-word");
  }

  async energy(t0, t1, win, hop) {
    const A = this.app;
    const mics = A.mics.filter((m) => m.src);
    if (!mics.length) return null;
    const n = Math.floor((t1 - t0 - win) / hop) + 1;
    const out = new Float64Array(Math.max(0, n));
    for (const m of mics) {
      const pcm = await m.src.read(t0 - (m.offset || 0), t1 - (m.offset || 0));
      const W = Math.round(win * m.src.sr), H = hop * m.src.sr;
      for (let k = 0; k < n; k++) {
        const a = Math.round(k * H);
        let s = 0;
        for (let i = a; i < a + W && i < pcm.length; i++) s += pcm[i] * pcm[i];
        out[k] += s / W;
      }
    }
    return out;
  }

  // ------------------------------------------------------------ playback

  joinSpan() { return 0.6; }

  playKind(kind, { short = false, auto = false } = {}) {
    const c = this.cut;
    if (!c) return;
    const pre = short ? 1.0 : 2.0, post = short ? 1.0 : 1.6;
    let pieces;
    if (kind === "through") pieces = [[Math.max(0, c.a - pre), c.a], [c.b, Math.min(this.app.duration, c.b + post)]];
    else if (kind === "original") pieces = [[Math.max(0, c.a - pre), Math.min(this.app.duration, c.b + post)]];
    else if (kind === "removed") pieces = [[c.a, c.b]];
    else if (kind === "before") pieces = [[Math.max(0, c.a - pre), c.a]];
    else if (kind === "after") pieces = [[c.b, Math.min(this.app.duration, c.b + post)]];
    this.play(kind + (auto ? "-auto" : ""), pieces);
  }

  play(kind, pieces) {
    const A = this.app, s = this.session;
    if (s) { s.plays++; s.kinds[kind] = (s.kinds[kind] || 0) + 1; }
    A.log("refine-play", { id: this.cut?.id, kind, pieces: pieces.map((p) => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000]) });
    A.playPieces(pieces, { tag: "refine-" + kind, loop: this.loop });
  }

  // ------------------------------------------------------------ keyboard (app forwards keys while open)

  onKey(e) {
    if (!this.cut) return false;
    const k = e.key;
    const fr = 1 / (this.app.fps || 25);
    const d = e.shiftKey ? fr : e.altKey ? 0.001 : 0.005;
    if (k === "ArrowLeft") { this.nudge(this.active, -d, e.shiftKey ? "key-frame" : e.altKey ? "key-1ms" : "key-5ms"); return true; }
    if (k === "ArrowRight") { this.nudge(this.active, d, e.shiftKey ? "key-frame" : e.altKey ? "key-1ms" : "key-5ms"); return true; }
    if (k === "Tab") { this.setActive(this.active === "a" ? "b" : "a"); return true; }
    if (k === " ") { if (this.app.engine.playing) this.app.engine.pause(); else this.playKind("through"); return true; }
    if (k === "Enter") { this.close("done"); return true; }
    if (k === "Escape") { this.close("closed"); return true; }
    if (k === "ArrowUp") { this.step(-1); return true; }
    if (k === "ArrowDown") { this.step(1); return true; }
    if (k.toLowerCase() === "o") { this.playKind("original"); return true; }
    if (k.toLowerCase() === "x") { this.playKind("removed"); return true; }
    if (k.toLowerCase() === "q") { this.toQuiet(this.active); return true; }
    return false;
  }

  // ------------------------------------------------------------ edge canvas interaction

  bindEdgeCanvas(E) {
    const A = this.app;
    const c = E.c;
    const tAt = (x) => { const r = c.getBoundingClientRect(); const cut = this.cut; const S = this.span[E.edge]; return cut[E.edge] - S + ((x - r.left) / r.width) * 2 * S; };
    c.addEventListener("pointerdown", (e) => {
      if (!this.cut || e.button !== 0) return;
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      this.setActive(E.edge);
      const cut = this.cut, from = cut[E.edge];
      const S = this.span[E.edge];
      const center = from;                                          // keep the view still while dragging
      let started = false;
      const r = c.getBoundingClientRect();
      const toT = (ev) => center - S + ((ev.clientX - r.left) / r.width) * 2 * S;
      const snapT = (t, ev) => (ev.altKey ? t : this.snapWord(t, (2 * S) / r.width * 6));
      const mv = (ev) => {
        if (!started) { started = true; A.history.push("Refine a cut edge"); }
        const t = snapT(toT(ev), ev);
        A.cmd.cutEdgeLive(cut.id, E.edge, t);
        this.dragView = { edge: E.edge, center };
        this.refreshLight();
        A.engine.scrub(t, 0.06);
      };
      const up = (ev) => {
        c.removeEventListener("pointermove", mv); c.removeEventListener("pointerup", up);
        this.dragView = null;
        if (!started) {                       // a click: move the edge there
          const t = snapT(toT(ev), ev);
          this.move(E.edge, t, "refine-click");
          return;
        }
        A.cmd.cutEdgeDone(cut.id, E.edge, from, "refine-drag");
        this.session && this.session.moves++;
        this.refresh();
        if (this.autoPlay) this.playKind("through", { short: true, auto: true });
      };
      c.addEventListener("pointermove", mv); c.addEventListener("pointerup", up);
    });
    c.addEventListener("wheel", (e) => {
      if (!this.cut) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        this.span[E.edge] = clamp(this.span[E.edge] * Math.exp(e.deltaY * 0.004), 0.02, 4);
        this.drawEdge(E);
        A.logUi("refine-zoom", { edge: E.edge, span: Math.round(this.span[E.edge] * 1000) });
      }
    }, { passive: false });
    c.addEventListener("pointermove", (e) => { if (!this.cut) return; E.hoverT = tAt(e.clientX); this.drawEdge(E); });
    c.addEventListener("pointerleave", () => { E.hoverT = null; this.drawEdge(E); });
  }

  snapWord(t, tol) {
    const W = this.app.words();
    let best = t, bd = tol;
    const i0 = Math.max(0, lowerBound(W, (w) => w.e > t - tol) - 1);
    for (let i = i0; i < W.length && W[i].s < t + tol; i++) for (const x of [W[i].s, W[i].e]) { const d = Math.abs(x - t); if (d < bd) { bd = d; best = x; } }
    return best;
  }

  refreshLight() {
    const c = this.cut;
    if (!c) return;
    for (const E of [this.edgeA, this.edgeB]) {
      E.val.textContent = fmtTime(c[E.edge], { dec: 3 });
      const auto = c.auto?.[E.edge], d = auto === undefined ? 0 : c[E.edge] - auto;
      E.moved.textContent = Math.abs(d) >= 0.0005 ? ` ${Math.round(Math.abs(d) * 1000)} ms ${d > 0 ? "later" : "earlier"} than first made` : "";
    }
    this.draw();
  }

  // ------------------------------------------------------------ drawing

  draw() {
    if (!this.cut || this.el.classList.contains("hidden")) return;
    this.drawEdge(this.edgeA);
    this.drawEdge(this.edgeB);
    this.drawJoin();
  }

  /** PCM of every mic for [t0,t1] (cached by window, refreshed async) */
  pcmFor(key, t0, t1) {
    const A = this.app;
    const have = this.pcm.get(key);
    if (have && have.t0 <= t0 + 1e-6 && have.t1 >= t1 - 1e-6 && have.data) return have;
    if (have?.pending === `${t0.toFixed(4)}:${t1.toFixed(4)}`) return have?.data ? have : null;
    const pad = (t1 - t0) * 0.5;
    const a = t0 - pad, b = t1 + pad;
    const job = `${t0.toFixed(4)}:${t1.toFixed(4)}`;
    this.pcm.set(key, { ...(have || {}), pending: job });
    Promise.all(A.mics.map((m) => (m.src ? m.src.read(a - (m.offset || 0), b - (m.offset || 0)) : Promise.resolve(null)))).then((data) => {
      const cur = this.pcm.get(key);
      if (cur?.pending !== job) return;
      this.pcm.set(key, { t0: a, t1: b, data, sr: A.mics.map((m) => m.src?.sr || 1) });
      this.draw();
    });
    return have?.data ? have : null;
  }

  sizeCanvas(c) {
    const dpr = devicePixelRatio || 1;
    const w = Math.max(10, c.clientWidth), hh = Math.max(10, c.clientHeight);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(hh * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(hh * dpr); }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { g, w, h: hh };
  }

  drawEdge(E) {
    const A = this.app, cut = this.cut;
    if (!cut) return;
    const { g, w, h: H } = this.sizeCanvas(E.c);
    const S = this.span[E.edge];
    const center = this.dragView?.edge === E.edge ? this.dragView.center : cut[E.edge];
    const t0 = center - S, t1 = center + S;
    const X = (t) => ((t - t0) / (t1 - t0)) * w;
    g.fillStyle = "#121316"; g.fillRect(0, 0, w, H);
    const wordsH = 22;
    // removed part
    const ra = Math.max(t0, cut.a), rb = Math.min(t1, cut.b);
    if (rb > ra) { g.fillStyle = "rgba(255,77,94,.13)"; g.fillRect(X(ra), 0, X(rb) - X(ra), H); }
    // auto (first made) position
    const auto = cut.auto?.[E.edge];
    if (auto !== undefined && Math.abs(auto - cut[E.edge]) > 0.0005) {
      g.strokeStyle = "rgba(255,255,255,.35)"; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(X(auto) + 0.5, wordsH); g.lineTo(X(auto) + 0.5, H); g.stroke(); g.setLineDash([]);
      g.fillStyle = "rgba(255,255,255,.45)"; g.font = "500 10px -apple-system, system-ui, sans-serif"; g.fillText("first made", X(auto) + 3, H - 5);
    }
    // grid: 10 ms ticks when close, 100 ms otherwise; frame lines
    const step = S < 0.08 ? 0.001 : S < 0.3 ? 0.01 : S < 1.2 ? 0.05 : 0.25;
    g.fillStyle = "rgba(255,255,255,.06)";
    for (let t = Math.ceil(t0 / step) * step; t < t1; t += step) g.fillRect(Math.round(X(t)), wordsH, 1, 4);
    const fps = A.fps;
    if (fps && (2 * S) * fps < w / 6) {
      g.fillStyle = "rgba(61,217,193,.22)";
      for (let f = Math.ceil(t0 * fps); f / fps < t1; f++) g.fillRect(Math.round(X(f / fps)), wordsH, 1, H - wordsH);
    }
    // words
    const W = A.words(), fx = A.fixMap();
    g.font = "500 11px -apple-system, system-ui, sans-serif"; g.textBaseline = "middle";
    const i0 = Math.max(0, lowerBound(W, (x) => x.e > t0) - 1);
    for (let i = i0; i < W.length && W[i].s < t1; i++) {
      const xa = X(W[i].s), xb = X(W[i].e);
      g.fillStyle = "rgba(255,255,255,.07)"; g.fillRect(xa, 2, Math.max(1, xb - xa - 1), wordsH - 4);
      g.fillStyle = "rgba(255,255,255,.25)"; g.fillRect(xa, 2, 1, H - 2);
      g.save(); g.beginPath(); g.rect(xa, 0, Math.max(0, xb - xa - 2), wordsH); g.clip();
      g.fillStyle = "#e8e9ec"; g.fillText(fx.get(i)?.to || W[i].w, xa + 3, wordsH / 2);
      g.restore();
    }
    // waveforms, one band per mic
    const pc = this.pcmFor(E.edge, t0, t1);
    const mics = A.mics;
    const band = (H - wordsH - 4) / Math.max(1, mics.length);
    mics.forEach((m, k) => {
      const mid = wordsH + 2 + band * k + band / 2, half = band / 2 - 3;
      g.fillStyle = "rgba(255,255,255,.05)"; g.fillRect(0, mid, w, 1);
      g.fillStyle = "rgba(255,255,255,.45)"; g.font = "600 10px -apple-system, system-ui, sans-serif"; g.textBaseline = "alphabetic";
      g.fillText(m.label, 5, wordsH + 2 + band * k + 12);
      const data = pc?.data?.[k];
      if (!data) return;
      const sr = pc.sr[k], off = m.offset || 0;
      const sPerPx = ((t1 - t0) * sr) / w;
      // auto-gain so quiet edges are visible: scale to the loudest sample in view (max 12x)
      let peak = 0;
      const sA = Math.floor((t0 - off - pc.t0) * sr), sB = Math.ceil((t1 - off - pc.t0) * sr);
      for (let s = Math.max(0, sA); s < Math.min(data.length, sB); s++) { const v = Math.abs(data[s]); if (v > peak) peak = v; }
      const gain = Math.min(48, 0.9 / Math.max(peak, 1e-5));
      const muted = (t) => A.edit.mutes.some((mu) => mu.track === m.id && t >= mu.a && t < mu.b);
      g.fillStyle = m.color;
      if (sPerPx < 2) {
        g.strokeStyle = m.color; g.lineWidth = 1.3; g.beginPath();
        for (let s = Math.max(0, sA); s <= Math.min(data.length - 1, sB); s++) {
          const x = X(pc.t0 + s / sr + off), y = mid - clamp(data[s] * gain, -1, 1) * half;
          if (s === Math.max(0, sA)) g.moveTo(x, y); else g.lineTo(x, y);
        }
        g.stroke();
      } else {
        for (let x = 0; x < w; x++) {
          const a = Math.floor((t0 + (x / w) * (t1 - t0) - off - pc.t0) * sr), b = Math.max(a + 1, Math.floor((t0 + ((x + 1) / w) * (t1 - t0) - off - pc.t0) * sr));
          let lo = 0, hi = 0;
          for (let s = Math.max(0, a); s < Math.min(data.length, b); s++) { const v = data[s]; if (v < lo) lo = v; if (v > hi) hi = v; }
          const tx = t0 + (x / w) * (t1 - t0);
          g.globalAlpha = tx >= cut.a && tx < cut.b ? 0.35 : muted(tx) ? 0.25 : 0.9;
          const y0 = mid - clamp(hi * gain, -1, 1) * half, y1 = mid - clamp(lo * gain, -1, 1) * half;
          g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
        }
        g.globalAlpha = 1;
      }
      if (gain > 1.5) { g.fillStyle = "rgba(255,255,255,.35)"; g.font = "500 9.5px -apple-system, system-ui, sans-serif"; g.fillText(`×${gain.toFixed(gain < 10 ? 1 : 0)}`, w - 30, wordsH + 2 + band * k + 12); }
    });
    // the edge
    const ex = X(cut[E.edge]);
    g.fillStyle = E.edge === this.active ? "#ffc93c" : "#ff4d5e";
    g.fillRect(ex - 1, 0, 2.5, H);
    g.beginPath(); g.moveTo(ex - 6, 0); g.lineTo(ex + 7, 0); g.lineTo(ex + 0.5, 8); g.fill();
    // crossfade zone: the engine lets each side run on xf/2 into the cut and fades them over each other
    const xf = this.xfOf(cut) / 1000 / 2;
    if (xf > 0) {
      const zw = X(t0 + xf) - X(t0);
      g.fillStyle = "rgba(255,201,60,.15)";
      g.fillRect(E.edge === "a" ? ex : ex - zw, wordsH, zw, H - wordsH);
    }
    // hover time
    if (E.hoverT != null) {
      const hx = X(E.hoverT);
      g.fillStyle = "rgba(255,255,255,.35)"; g.fillRect(Math.round(hx), wordsH, 1, H - wordsH);
      const s = `${fmtDelta(E.hoverT - cut[E.edge])}`;
      g.font = "600 10.5px -apple-system, system-ui, sans-serif";
      const tw = g.measureText(s).width + 8;
      g.fillStyle = "rgba(10,10,12,.85)"; g.fillRect(clamp(hx - tw / 2, 0, w - tw), H - 18, tw, 15);
      g.fillStyle = "#e8e9ec"; g.textBaseline = "alphabetic"; g.fillText(s, clamp(hx - tw / 2, 0, w - tw) + 4, H - 7);
    }
    // scale label
    g.fillStyle = "rgba(255,255,255,.4)"; g.font = "500 10px -apple-system, system-ui, sans-serif"; g.textBaseline = "alphabetic";
    g.fillText(`${Math.round(S * 2000)} ms shown · scroll to zoom`, 5, H - 5);
  }

  drawJoin() {
    const A = this.app, cut = this.cut;
    const { g, w, h: H } = this.sizeCanvas(this.joinC);
    g.fillStyle = "#121316"; g.fillRect(0, 0, w, H);
    const S = this.joinSpan();
    const pa = this.pcmFor("ja", cut.a - S, cut.a), pb = this.pcmFor("jb", cut.b, cut.b + S);
    const mics = A.mics, band = H / Math.max(1, mics.length);
    const half = w / 2;
    mics.forEach((m, k) => {
      const mid = band * k + band / 2, hh = band / 2 - 3;
      g.fillStyle = "rgba(255,255,255,.05)"; g.fillRect(0, mid, w, 1);
      for (const [pc, from, x0] of [[pa, cut.a - S, 0], [pb, cut.b, half]]) {
        const data = pc?.data?.[k];
        if (!data) continue;
        const sr = pc.sr[k], off = m.offset || 0;
        g.fillStyle = m.color;
        for (let x = 0; x < half; x++) {
          const ta = from + (x / half) * S, tb = from + ((x + 1) / half) * S;
          const a = Math.floor((ta - off - pc.t0) * sr), b = Math.max(a + 1, Math.floor((tb - off - pc.t0) * sr));
          let lo = 0, hi = 0;
          for (let s = Math.max(0, a); s < Math.min(data.length, b); s++) { const v = data[s]; if (v < lo) lo = v; if (v > hi) hi = v; }
          const muted = A.edit.mutes.some((mu) => mu.track === m.id && ta >= mu.a && ta < mu.b);
          g.globalAlpha = muted ? 0.25 : 0.9;
          g.fillRect(x0 + x, mid - clamp(hi * 1.6, -1, 1) * hh, 1, Math.max(1, (hi - lo) * 1.6 * hh));
        }
        g.globalAlpha = 1;
      }
    });
    g.fillStyle = "#ffc93c"; g.fillRect(half - 1, 0, 2, H);
    this.joinInfo.textContent = `${fmtTime(cut.a, { dec: 3 })} ⟶ ${fmtTime(cut.b, { dec: 3 })} · ${this.xfOf(cut)} ms crossfade · click to play from there`;
  }
}
