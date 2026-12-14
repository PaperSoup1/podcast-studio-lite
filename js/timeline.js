// The timeline: ruler, camera lanes (filmstrips), the words lane, one lane per mic (waveform), and an
// overview strip. Every lane can be dragged taller/shorter on its own (the handle under its name). Canvas-drawn
// so it stays fast with hours of audio.
import { h, clamp, fmtTime, lowerBound, fmtDur, throttle, escapeHtml } from "./util.js";
import { peakRange, PEAK_BASE, ENV_HOP } from "./media.js";
import { camAt } from "./monitor.js";
import { menu } from "./ui.js";
import { icon } from "./icons.js";

const RULER_H = 26, OV_H = 26;
const MIN_LANE = 22, MAX_LANE = 520;
const MAX_PPS = 24000;
const TICKS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
const THUMB_Q = [1 / 24, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60, 120];
const C = {
  bg: "#111214", lane: "#18191c", laneAlt: "#1b1c20", line: "#2a2d33", text: "#e8e9ec", dim: "#8b8f98",
  red: "#ff4d5e", yellow: "#ffc93c", orange: "#ff9f43", blue: "#4da3ff", green: "#5ffd44", teal: "#3dd9c1", purple: "#a48bff",
};

/** a word as it fits in `room` pixels: whole, shortened with "…" (3 letters at least), or not at all */
function fitText(g, s, room) {
  const w = g.measureText(s).width;
  if (w <= room) return s;
  let n = Math.floor((s.length * room) / w);
  while (n >= 3 && g.measureText(s.slice(0, n) + "…").width > room) n--;
  return n >= 3 ? s.slice(0, n) + "…" : "";
}

export class Timeline {
  constructor(app, root) {
    this.app = app;
    this.root = root;
    this.pps = 10; this.t0 = 0;
    this.view = "cuts";                 // "cuts" = original timeline with the cuts shown, "edit" = cuts closed up
    this.snapOn = true;
    this.follow = true;
    this.hover = null;                  // {x, y, d}
    this.drag = null;
    this.pcmView = new Map();           // trackId -> {s0, s1, pcm, pending}
    this.lanes = [];
    this.build();
  }

  // ------------------------------------------------------------ DOM

  build() {
    const A = this.app;
    const kb = (cls, key, tip, fn, ...kids) => A.keyBtn(cls, key, tip, fn, ...kids);
    this.zoomOut = kb(".icon.ghost", "zoomOut", "Zoom out", () => this.zoomBy(1 / 1.6), icon("minus", 15));
    this.zoomIn = kb(".icon.ghost", "zoomIn", "Zoom in", () => this.zoomBy(1.6), icon("plus", 15));
    this.zoomSlider = h("input.zoom", { type: "range", min: 0, max: 1000, value: 0, title: "Zoom", "aria-label": "Zoom", oninput: () => this.setZoomFrac(this.zoomSlider.value / 1000) });
    this.viewSegs = h("div.segs.tl-view",
      kb(".seg.on", "timelineView", "Show the whole recording, with the cuts in red", () => this.setView("cuts"), "With cuts"),
      kb(".seg", "timelineView", "Show the result: cuts closed up", () => this.setView("edit"), "Result"));
    this.snapBtn = h("button.toggle.on", { title: "Snap to words, cuts and the playhead (hold Alt while dragging to switch it off)", onclick: () => { this.snapOn = !this.snapOn; this.snapBtn.classList.toggle("on", this.snapOn); A.log("snap", { on: this.snapOn }); } }, icon("magnet", 14), h("span", "Snap"));
    this.followBtn = kb(".toggle.on", "follow", "The timeline follows the playhead while playing", () => this.toggleFollow(), icon("follow", 14), h("span", "Follow"));
    this.selInfo = h("span.sel-info", "");
    const tool = (key, tip, ic, label, fn) => kb(".tool", key, tip, fn, icon(ic, 15), h("span", label));
    this.toolbar = h("div.tl-bar",
      h("div.grp", this.zoomOut, this.zoomSlider, this.zoomIn, kb(".tool", "zoomFit", "Show the whole timeline", () => { this.fit(); A.logUi("zoom-fit"); }, icon("fit", 15), h("span", "Fit"))),
      h("div.grp", this.viewSegs, this.snapBtn, this.followBtn),
      this.selInfo,
      h("div.grp.right",
        tool("cut", "Cut the selection: it's removed from the video and every track", "scissors", "Cut", () => A.cmd.cutSelection("button")),
        tool("restore", "Bring back whatever is cut inside the selection", "restore", "Restore", () => A.cmd.restoreSelection("button")),
        tool("muteMic", "Silence one mic in the selection (a cough, a bump); everything else keeps playing", "micOff", "Mute mic", () => A.cmd.muteSelection(null, "button")),
        tool("split", "Split at the playhead. Split on both sides of a part, click it, then press Delete to cut it", "split", "Split", () => A.cmd.split("button")),
        tool("fineTune", "Fine-tune the nearest cut: hear the join, move each edge by the millisecond", "tune", "Fine-tune", () => A.cmd.refineNearest("button")),
        tool("note", "Write a note at the playhead", "note", "Note", () => A.cmd.addNote("button"))));
    this.heads = h("div.tl-heads");
    this.rulerC = h("canvas.tl-ruler");
    this.baseC = h("canvas.tl-base");
    this.overC = h("canvas.tl-over");
    this.ovC = h("canvas.tl-ov");
    this.tip = h("div.tl-tip.hidden");
    this.lanesWrap = h("div.tl-lanes", h("div.tl-stack", this.baseC, this.overC));
    this.headsWrap = h("div.tl-heads-wrap", this.heads);
    const grid = h("div.tl-grid",
      h("div.tl-corner", h("span.tl-clock", "")),
      h("div.tl-ruler-wrap", this.rulerC),
      this.headsWrap, this.lanesWrap,
      h("div.tl-ov-corner", h("span.dim", "overview")),
      h("div.tl-ov-wrap", this.ovC));
    this.root.append(this.toolbar, grid, this.tip);
    this.clock = grid.querySelector(".tl-clock");
    this.lanesWrap.addEventListener("scroll", () => { this.headsWrap.scrollTop = this.lanesWrap.scrollTop; });
    this.headsWrap.addEventListener("wheel", (e) => { this.lanesWrap.scrollTop += e.deltaY; e.preventDefault(); }, { passive: false });
    new ResizeObserver(() => this.layout()).observe(this.lanesWrap);
    this.bindPointer();
  }

  /** lanes: [{id, kind:'cam'|'words'|'mic', label, color, h, ref}] */
  setLanes(lanes) {
    this.lanes = lanes;
    this.heads.replaceChildren(...lanes.map((L) => this.headFor(L)));
    this.layout();
  }

  headFor(L) {
    const A = this.app;
    const grip = h("div.lane-grip", { title: "Drag up or down to resize this lane" }, h("span"));
    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const y0 = e.clientY, h0 = L.h;
      grip.setPointerCapture(e.pointerId);
      L.auto = false;
      const mv = (ev) => { L.h = clamp(Math.round(h0 + ev.clientY - y0), MIN_LANE, MAX_LANE); this.layout(); };
      const up = () => { grip.removeEventListener("pointermove", mv); grip.removeEventListener("pointerup", up); A.laneResized(L); };
      grip.addEventListener("pointermove", mv); grip.addEventListener("pointerup", up);
    });
    let body;
    if (L.kind === "mic") {
      const t = L.ref;
      const m = h("button.mini" + (t.mute ? ".on.red" : ""), { title: "Mute this mic while listening (doesn't change the edit)", onclick: () => { A.cmd.trackToggle(t, "mute"); m.classList.toggle("on", t.mute); m.classList.toggle("red", t.mute); } }, "M");
      const s = h("button.mini" + (t.solo ? ".on" : ""), { title: "Solo: hear only this mic", onclick: () => { A.cmd.trackToggle(t, "solo"); s.classList.toggle("on", t.solo); } }, "S");
      // the slider is the person's own adjustment; the automatic volume (if on) comes on top and is shown beside it
      const vol = h("input.vol", { type: "range", min: -24, max: 24, step: 0.5, value: t.trimDb || 0, "aria-label": `${L.label}'s volume` });
      const sgn = (x) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(Math.round(x * 10) / 10)}`;
      const volLabel = h("span.vol-label");
      const autoTag = h("span.vol-auto");
      const showVol = () => {
        volLabel.textContent = `${sgn(t.trimDb || 0)} dB`;
        const au = t.autoDb || 0;
        autoTag.textContent = au ? `auto ${sgn(au)}` : "";
        autoTag.title = au ? `Automatic volume changes this mic by ${sgn(au)} dB so the voices are about as loud as each other (Settings).` : "";
        vol.title = `Your adjustment for ${L.label}'s mic, on top of the automatic volume. Double-click to reset.`;
      };
      L.showVol = showVol;
      showVol();
      vol.addEventListener("input", () => { A.cmd.trackGain(t, parseFloat(vol.value), false); showVol(); });
      vol.addEventListener("change", () => { A.cmd.trackGain(t, parseFloat(vol.value), true); showVol(); });
      vol.addEventListener("dblclick", () => { vol.value = 0; A.cmd.trackGain(t, 0, true); showVol(); });
      const amp = h("button.mini", { title: "Make the waveform bigger (only how it looks, not the sound)", onclick: () => { t.amp = t.amp >= 16 ? 1 : (t.amp || 1) * 2; amp.textContent = "×" + t.amp; this.requestDraw(); } }, "×" + (t.amp || 1));
      const db = h("button.mini" + (t.db ? ".on" : ""), { title: "Loudness view: makes quiet sounds like breaths and clicks easy to see", onclick: () => { t.db = !t.db; db.classList.toggle("on", t.db); this.requestDraw(); } }, "dB");
      const meter = h("div.meter", h("div.meter-fill"));
      L.meter = meter.firstChild;
      const quiet = (t.norm || 1) > 1.5 ? h("span.lane-kind.quiet", { title: `A quiet recording: its waveform is shown ${Math.round(t.norm)}× bigger so you can see it. How it sounds is set by the volume below.` }, `wave ×${Math.round(t.norm)}`)
        : t.takes ? h("span.lane-kind", { title: `This recording stopped and started again: ${t.parts.length} takes, each where it happened. Right-click a take to move it.` }, `${t.parts.length} takes`) : h("span.lane-kind", "mic");
      body = [h("div.lane-title", h("span.dot", { style: { background: L.color } }), h("span.lane-name", L.label), quiet),
        h("div.lane-ctrls", m, s, amp, db), h("div.lane-vol", vol, volLabel, autoTag), meter];
    } else if (L.kind === "cam") {
      const n = L.group?.cams.length || 1;
      const sub = [n > 1 ? `${n} takes` : "", A.camGroups.length > 1 ? "line = in the video" : ""].filter(Boolean).join(" · ");
      body = [h("div.lane-title", h("span.dot", { style: { background: L.color } }), h("span.lane-name", L.label), h("span.lane-kind", "camera")),
        sub ? h("div.lane-sub", { title: [n > 1 ? `This camera stopped and started again: ${n} takes, each where it happened.` : "", A.camGroups.length > 1 ? "The colored line along the top shows when this camera is in the video (yellow: chosen by hand)." : ""].filter(Boolean).join(" ") }, sub) : null];
    } else {
      body = [h("div.lane-title", h("span.lane-name", "Words"), h("span.lane-kind", L.sub || ""))];
    }
    const el = h("div.lane-head." + L.kind, { style: { height: L.h + "px" } }, body, grip);
    L.head = el;
    return el;
  }

  layout() {
    const dpr = devicePixelRatio || 1;
    const w = Math.max(50, this.lanesWrap.clientWidth);
    this.W = w;
    const autos = this.lanes.filter((L) => L.auto);
    if (autos.length && this.lanesWrap.clientHeight > 0) {
      const fixed = this.lanes.reduce((sum, L) => sum + (L.auto ? 0 : L.h), 0);
      const each = clamp(Math.floor((this.lanesWrap.clientHeight - fixed) / autos.length), 64, MAX_LANE);
      for (const L of autos) L.h = each;
    }
    let y = 0;
    for (const L of this.lanes) { L.y = y; y += L.h; if (L.head) L.head.style.height = L.h + "px"; }
    this.H = Math.max(y, 10);
    for (const [c, hh] of [[this.baseC, this.H], [this.overC, this.H], [this.rulerC, RULER_H], [this.ovC, OV_H]]) {
      c.width = Math.round(w * dpr); c.height = Math.round(hh * dpr);
      c.style.width = w + "px"; c.style.height = hh + "px";
    }
    this.baseC.parentElement.style.height = this.H + "px";
    if (!this.fitted && this.app.duration > 0) this.fit();
    this.clampView();
    this.requestDraw();
  }

  // ------------------------------------------------------------ coordinates

  get edited() { return this.view === "edit"; }
  dispDur() { return this.edited ? this.app.map.total : this.app.duration; }
  toDisp(raw) { return this.edited ? this.app.map.rawToOutClamped(raw) : raw; }
  toRaw(d) { return this.edited ? this.app.map.outToRaw(d) : d; }
  x(d) { return (d - this.t0) * this.pps; }
  d(x) { return this.t0 + x / this.pps; }
  pieces(d0, d1) { return this.edited ? this.app.map.piecesOut(d0, d1) : [{ rawA: Math.max(0, d0), rawB: Math.min(this.app.duration, d1), outA: Math.max(0, d0) }]; }
  minPps() { return Math.max(0.01, (this.W - 10) / Math.max(1, this.dispDur())); }

  fit() {
    if (!this.W) return;
    this.pps = this.minPps(); this.t0 = 0; this.fitted = true;
    this.syncZoomSlider(); this.requestDraw();
  }
  clampView() {
    this.pps = clamp(this.pps, this.minPps(), MAX_PPS);
    const vis = this.W / this.pps;
    this.t0 = clamp(this.t0, 0, Math.max(0, this.dispDur() - vis * 0.92));
  }
  zoomBy(f, aroundX = null) {
    const ax = aroundX ?? (this.playheadVisible() ? this.x(this.toDisp(this.app.rawNow())) : this.W / 2);
    const dAt = this.d(ax);
    this.pps = clamp(this.pps * f, this.minPps(), MAX_PPS);
    this.t0 = dAt - ax / this.pps;
    this.clampView(); this.syncZoomSlider(); this.requestDraw();
    this.logZoom();
  }
  setZoomFrac(fr) {
    const lo = Math.log(this.minPps()), hi = Math.log(MAX_PPS);
    const ax = this.playheadVisible() ? this.x(this.toDisp(this.app.rawNow())) : this.W / 2;
    const dAt = this.d(ax);
    this.pps = Math.exp(lo + (hi - lo) * fr);
    this.t0 = dAt - ax / this.pps;
    this.clampView(); this.requestDraw(); this.logZoom();
  }
  syncZoomSlider() {
    const lo = Math.log(this.minPps()), hi = Math.log(MAX_PPS);
    this.zoomSlider.value = String(Math.round(((Math.log(this.pps) - lo) / (hi - lo)) * 1000));
  }
  logZoom = throttle(() => this.app.logUi("zoom", { pps: Math.round(this.pps * 10) / 10, t0: Math.round(this.t0 * 100) / 100 }), 1500);
  playheadVisible() { const x = this.x(this.toDisp(this.app.rawNow())); return x >= 0 && x <= this.W; }

  /** zoom so raw [a,b] fills the view */
  showRange(a, b, pad = 0.15) {
    const da = this.toDisp(a), db = this.toDisp(b);
    const span = Math.max(0.05, db - da);
    this.pps = clamp(this.W / (span * (1 + 2 * pad)), this.minPps(), MAX_PPS);
    this.t0 = da - span * pad;
    this.clampView(); this.syncZoomSlider(); this.requestDraw();
  }
  centerOn(raw) {
    const d = this.toDisp(raw);
    const x = this.x(d);
    if (x < this.W * 0.05 || x > this.W * 0.95) { this.t0 = d - (this.W * 0.3) / this.pps; this.clampView(); this.requestDraw(); }
  }

  setView(v) {
    if (v === this.view) return;
    const ph = this.app.rawNow();
    const frac = (this.x(this.toDisp(ph)) / this.W) || 0.3;
    this.view = v;
    this.viewSegs.children[0].classList.toggle("on", v === "cuts");
    this.viewSegs.children[1].classList.toggle("on", v === "edit");
    this.t0 = this.toDisp(ph) - (clamp(frac, 0.05, 0.95) * this.W) / this.pps;
    this.clampView(); this.syncZoomSlider(); this.requestDraw();
    this.app.logUi("tl-view", { view: v });
  }

  toggleFollow() {
    this.follow = !this.follow;
    this.followBtn.classList.toggle("on", this.follow);
    this.app.logUi("follow", { on: this.follow });
  }

  // ------------------------------------------------------------ drawing

  requestDraw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.draw(); });
  }

  draw() {
    if (!this.W || !this.app.duration) return;
    const dpr = devicePixelRatio || 1;
    const g = this.baseC.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = C.bg; g.fillRect(0, 0, this.W, this.H);
    const d0 = this.d(0), d1 = this.d(this.W);
    for (const L of this.lanes) {
      g.save();
      g.beginPath(); g.rect(0, L.y, this.W, L.h); g.clip();
      g.fillStyle = L.kind === "words" ? C.laneAlt : C.lane; g.fillRect(0, L.y, this.W, L.h);
      if (L.kind === "cam") this.drawCam(g, L, d0, d1);
      else if (L.kind === "mic") this.drawMic(g, L, d0, d1);
      else if (L.kind === "words") this.drawWords(g, L, d0, d1);
      g.restore();
      g.fillStyle = C.line; g.fillRect(0, L.y + L.h - 1, this.W, 1);
    }
    this.drawEditMarks(g, d0, d1);
    this.drawRuler();
    this.drawOverview();
    this.drawOverlay();
    this.app.thumbsKeep?.(this.toRaw(d0) - 5, this.toRaw(d1) + 5);
  }

  drawCam(g, L, d0, d1) {
    const A = this.app;
    const cams = L.group?.cams || [L.ref];
    const tw = Math.max(16, ((L.h - 6) * 16) / 9);
    const need = tw / this.pps;
    const q = THUMB_Q.find((x) => x >= need) || THUMB_Q[THUMB_Q.length - 1];
    const takeAt = (raw) => cams.find((c) => raw >= c.offset - 0.02 && raw < c.offset + (c.duration || Infinity)) || (cams.length === 1 ? cams[0] : null);
    const start = Math.floor(d0 / q) * q;
    for (let d = start; d < d1 + q; d += q) {
      const raw = this.toRaw(d), c = takeAt(raw);
      if (!c) continue;                                     // between takes: no picture
      const th = A.thumbs.get(c.id);
      if (!th) continue;
      const bm = th.get(raw - (c.offset || 0), Math.max(q, 1 / 24));
      const x = this.x(d);
      const w = Math.min(tw, q * this.pps) - 1;
      if (bm) g.drawImage(bm, x, L.y + 4, w, L.h - 7);
      else { g.fillStyle = "#222428"; g.fillRect(x, L.y + 4, w, L.h - 7); }
    }
    if (cams.length > 1) this.drawTakeMarks(g, L, cams.map((c) => ({ a: c.offset, b: c.offset + (c.duration || 0) })));
    // the line along the top: when this camera is in the video (yellow where it was chosen by hand)
    if (A.camGroups.length > 1) {
      const ids = new Set(cams.map((c) => c.id));
      for (const p of this.pieces(d0, d1)) {
        const step = Math.max(0.05, 2 / this.pps);
        for (let r = p.rawA; r < p.rawB; r += step) {
          if (!A.camsAt(r).some((id) => ids.has(id))) continue;
          g.fillStyle = camAt([], A.edit.cams, r).override ? C.yellow : L.color;
          g.fillRect(this.x(p.outA + (r - p.rawA)), L.y, Math.max(1, step * this.pps + 0.5), 3);
        }
      }
    }
  }

  /** where each take of a lane starts ("take 2"), and the gaps between takes (nothing was recorded there) */
  drawTakeMarks(g, L, spans) {
    const sorted = [...spans].sort((x, y) => x.a - y.a);
    let prev = 0;
    sorted.forEach((s, k) => {
      for (const [xa, xb] of this.rawSpanToX(prev, s.a)) { g.fillStyle = "rgba(10,10,12,.6)"; g.fillRect(xa, L.y, xb - xa, L.h); }
      prev = Math.max(prev, s.b);
      for (const [xa] of this.rawSpanToX(s.a, s.a + 0.001)) {
        g.fillStyle = "rgba(255,255,255,.55)"; g.fillRect(Math.round(xa), L.y, 1, L.h);
        this.label(g, `take ${k + 1}`, xa + 4, L.y + L.h - 5, "rgba(255,255,255,.7)");
      }
    });
    for (const [xa, xb] of this.rawSpanToX(prev, this.app.duration)) { g.fillStyle = "rgba(10,10,12,.6)"; g.fillRect(xa, L.y, xb - xa, L.h); }
  }

  drawWords(g, L, d0, d1) {
    const A = this.app;
    const W = A.words();
    if (!W.length) { this.label(g, "no transcript yet", 8, L.y + L.h / 2 + 4, C.dim); return; }
    const st = A.wordStates, fx = A.fixMap(), sg = A.suggByWord();
    const font = Math.min(13, Math.max(9, L.h - 14));
    g.font = `500 ${font}px -apple-system, system-ui, sans-serif`;
    g.textBaseline = "middle";
    for (const p of this.pieces(d0, d1)) {
      const i0 = Math.max(0, lowerBound(W, (w) => w.e > p.rawA) - 1);
      for (let i = i0; i < W.length && W[i].s < p.rawB; i++) {
        const w = W[i];
        const xa = this.x(p.outA + (Math.max(w.s, p.rawA) - p.rawA)), xb = this.x(p.outA + (Math.min(w.e, p.rawB) - p.rawA));
        if (xb - xa < 0.5) continue;
        const cut = st[i] === 1, part = st[i] === 2;
        const sel = A.sel?.words && A.sel.words.t === A.activeT && i >= A.sel.words.i0 && i <= A.sel.words.i1;
        g.fillStyle = sel ? "rgba(77,163,255,.45)" : cut ? "rgba(255,77,94,.16)" : w.src === "est" ? "#24262b" : "#272a30";
        g.fillRect(xa + 0.5, L.y + 3, Math.max(1, xb - xa - 1), L.h - 7);
        const s = sg.get(i);
        if (s && !cut) { g.fillStyle = A.edit.sugg[s.sid]?.d === "keep" ? "rgba(139,143,152,.6)" : C.orange; g.fillRect(xa + 0.5, L.y + L.h - 6, Math.max(1, xb - xa - 1), 2); }
        const f = xb - xa > 14 ? fx.get(i) : null;
        const txt = xb - xa > 14 ? fitText(g, f ? f.to : w.w, xb - xa - 5) : "";
        if (txt) {
          g.fillStyle = cut ? "rgba(255,77,94,.8)" : f ? C.green : part ? C.orange : C.text;
          g.save(); g.beginPath(); g.rect(xa + 2, L.y, xb - xa - 4, L.h); g.clip();
          g.fillText(txt, xa + 3, L.y + L.h / 2 - 1);
          if (cut) { g.fillRect(xa + 2, L.y + L.h / 2 - 1, Math.min(g.measureText(txt).width + 2, xb - xa - 4), 1.2); }
          g.restore();
        }
      }
    }
  }

  drawMic(g, L, d0, d1) {
    const A = this.app, t = L.ref;
    const pk = A.peaks.get(t.id), src = t.src;
    const mid = L.y + L.h / 2, half = L.h / 2 - 3;
    g.fillStyle = "rgba(255,255,255,.05)"; g.fillRect(0, mid, this.W, 1);
    if (!pk) { this.label(g, t.peaksFailed ? "couldn't read this sound" : A.peaksProgress?.[t.id] != null ? `reading sound… ${Math.round(A.peaksProgress[t.id] * 100)}%` : "reading sound…", 8, mid + 4, t.peaksFailed ? C.red : C.dim); return; }
    const sr = pk.sr, amp = (t.amp || 1) * (t.norm || 1), dbm = !!t.db, off = t.offset || 0;
    const scale = (v) => {
      if (dbm) { const a = Math.abs(v); const y = a < 1e-3 ? 0 : Math.max(0, (20 * Math.log10(a) + 60) / 60); return Math.sign(v) * Math.min(1, y * (amp > 1 ? Math.min(1.6, 1 + (amp - 1) * 0.1) : 1)); }
      return clamp(v * amp, -1, 1);
    };
    const spp = sr / this.pps;
    const col = L.color;
    for (const p of this.pieces(d0, d1)) {
      const xA = Math.floor(this.x(p.outA)), xB = Math.ceil(this.x(p.outA + (p.rawB - p.rawA)));
      let pcm = null, ps0 = 0;
      if (spp < PEAK_BASE) {
        const s0 = Math.floor((p.rawA - off) * sr) - 4, s1 = Math.ceil((p.rawB - off) * sr) + 4;
        const cv = this.pcmView.get(t.id);
        if (cv && cv.s0 <= s0 && cv.s1 >= s1) { pcm = cv.pcm; ps0 = cv.s0; }
        else if (!cv?.pending || cv.pending !== `${s0}:${s1}`) {
          const key = `${s0}:${s1}`;
          const pad = Math.round((s1 - s0) * 0.5);
          this.pcmView.set(t.id, { ...(cv || {}), pending: key });
          src.readSamples(s0 - pad, s1 + pad).then((x) => { this.pcmView.set(t.id, { s0: s0 - pad, s1: s1 + pad, pcm: x }); this.requestDraw(); });
        }
      }
      const rawAtX = (x) => p.rawA + (x - this.x(p.outA)) / this.pps;
      if (pcm && spp < 1.5) {
        // individual samples: a line (and dots when very close)
        g.strokeStyle = col; g.lineWidth = 1.2; g.beginPath();
        const sA = Math.floor((rawAtX(xA) - off) * sr), sB = Math.ceil((rawAtX(xB) - off) * sr);
        for (let s = sA; s <= sB; s++) {
          const v = pcm[s - ps0] || 0;
          const x = this.x(p.outA + (s / sr + off - p.rawA));
          const y = mid - scale(v) * half;
          if (s === sA) g.moveTo(x, y); else g.lineTo(x, y);
        }
        g.stroke();
        if (spp < 0.25) {
          g.fillStyle = col;
          for (let s = sA; s <= sB; s++) { const x = this.x(p.outA + (s / sr + off - p.rawA)); g.fillRect(x - 1.5, mid - scale(pcm[s - ps0] || 0) * half - 1.5, 3, 3); }
        }
        continue;
      }
      // min/max per pixel column + a brighter RMS band
      g.fillStyle = col;
      const env = pk.env;
      for (let x = Math.max(0, xA); x < Math.min(this.W, xB); x++) {
        const r0 = rawAtX(x) - off, r1 = r0 + 1 / this.pps;
        let lo, hi;
        if (pcm) {
          lo = 0; hi = 0;
          const a = Math.floor(r0 * sr) - ps0, b = Math.max(a + 1, Math.ceil(r1 * sr) - ps0);
          for (let k = a; k < b; k++) { const v = pcm[k] || 0; if (v < lo) lo = v; if (v > hi) hi = v; }
        } else [lo, hi] = peakRange(pk, r0 * sr, r1 * sr, spp);
        const y0 = mid - scale(hi) * half, y1 = mid - scale(lo) * half;
        g.globalAlpha = 0.55;
        g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
        if (env && this.pps < 400) {
          const f0 = Math.floor(r0 / ENV_HOP), f1 = Math.max(f0 + 1, Math.ceil(r1 / ENV_HOP));
          let rms = 0;
          for (let f = f0; f < f1 && f < env.length; f++) if (f >= 0 && env[f] > rms) rms = env[f];
          const yr = scale(rms * 1.2) * half;
          g.globalAlpha = 0.95;
          g.fillRect(x, mid - yr, 1, Math.max(1, yr * 2));
        }
        if (hi >= 0.999 || lo <= -0.999) { g.globalAlpha = 1; g.fillStyle = C.red; g.fillRect(x, L.y + 1, 1, 3); g.fillStyle = col; }
      }
      g.globalAlpha = 1;
    }
    // mic mutes on this lane
    for (const m of A.edit.mutes) {
      if (m.track !== t.id) continue;
      for (const [xa, xb] of this.rawSpanToX(m.a, m.b)) {
        g.fillStyle = "rgba(10,10,12,.72)"; g.fillRect(xa, L.y, xb - xa, L.h);
        this.hatch(g, xa, L.y, xb - xa, L.h, "rgba(255,201,60,.35)");
        if (xb - xa > 60) this.label(g, "Muted", xa + 5, L.y + 13, C.yellow);
      }
    }
    if (t.takes) this.drawTakeMarks(g, L, t.parts.map((p) => ({ a: p.offset, b: p.offset + p.src.duration })));
    if (t.mute || (A.mics.some((x) => x.solo) && !t.solo)) { g.fillStyle = "rgba(17,18,20,.55)"; g.fillRect(0, L.y, this.W, L.h); }
  }

  /** raw span -> x ranges on screen (two or more if the edited view splits it) */
  rawSpanToX(a, b) {
    if (!this.edited) return [[this.x(a), this.x(b)]].filter(([xa, xb]) => xb > 0 && xa < this.W);
    const out = [];
    for (const s of this.app.map.segs) {
      const lo = Math.max(a, s[0]), hi = Math.min(b, s[1]);
      if (hi > lo) out.push([this.x(this.app.map.rawToOut(lo)), this.x(this.app.map.rawToOut(lo) + (hi - lo))]);
    }
    return out.filter(([xa, xb]) => xb > 0 && xa < this.W);
  }

  hatch(g, x, y, w, hh, col) {
    g.save(); g.beginPath(); g.rect(x, y, w, hh); g.clip();
    g.strokeStyle = col; g.lineWidth = 1;
    g.beginPath();
    for (let k = x - hh; k < x + w; k += 7) { g.moveTo(k, y + hh); g.lineTo(k + hh, y); }
    g.stroke(); g.restore();
  }

  label(g, s, x, y, col = C.text, size = 11, weight = 500) {
    g.font = `${weight} ${size}px -apple-system, system-ui, sans-serif`;
    g.fillStyle = col; g.textBaseline = "alphabetic"; g.fillText(s, x, y);
  }

  drawEditMarks(g, d0, d1) {
    const A = this.app;
    // cuts
    if (!this.edited) {
      for (const c of A.edit.cuts) {
        if (c.b < d0 || c.a > d1) continue;
        const xa = this.x(c.a), xb = this.x(c.b);
        const hot = this.hover?.cut === c.id || A.sel?.cut === c.id || A.refineCutId === c.id;
        g.fillStyle = hot ? "rgba(255,77,94,.30)" : "rgba(255,77,94,.20)";
        g.fillRect(xa, 0, Math.max(1, xb - xa), this.H);
        this.hatch(g, xa, 0, xb - xa, this.H, "rgba(255,77,94,.22)");
        g.fillStyle = C.red;
        g.fillRect(xa - 0.5, 0, 1.5, this.H); g.fillRect(xb - 1, 0, 1.5, this.H);
        if (xb - xa > 46) this.label(g, `${fmtDur(c.b - c.a)}${c.n ? " · tuned" : ""}`, xa + 4, 12, "#ffd0d5", 10.5, 600);
      }
    } else {
      for (const j of A.map.joins()) {
        if (j.out < d0 || j.out > d1) continue;
        const x = this.x(j.out);
        const c = A.cutBetween(j.rawA, j.rawB);
        const hot = c && (this.hover?.cut === c.id || A.sel?.cut === c.id || A.refineCutId === c.id);
        g.fillStyle = hot ? C.yellow : C.red;
        g.fillRect(x - (hot ? 1 : 0.5), 0, hot ? 2.5 : 1.5, this.H);
      }
    }
    // splits
    g.strokeStyle = "rgba(255,255,255,.7)"; g.setLineDash([4, 4]); g.lineWidth = 1;
    for (const s of A.edit.splits) {
      const x = this.x(this.toDisp(s));
      if (x < 0 || x > this.W) continue;
      g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, this.H); g.stroke();
    }
    g.setLineDash([]);
    // selection
    const s = A.sel;
    if (s && s.b > s.a) {
      for (const [xa, xb] of this.edited ? [[this.x(this.toDisp(s.a)), this.x(this.toDisp(s.b))]] : this.rawSpanToX(s.a, s.b)) {
        g.fillStyle = "rgba(77,163,255,.18)"; g.fillRect(xa, 0, Math.max(1, xb - xa), this.H);
        g.fillStyle = C.blue; g.fillRect(xa, 0, 1, this.H); g.fillRect(xb - 1, 0, 1, this.H);
        const L = this.lanes.find((l) => l.id === s.lane);
        if (L) { g.fillStyle = "rgba(77,163,255,.22)"; g.fillRect(xa, L.y, Math.max(1, xb - xa), L.h); }
      }
    }
  }

  drawRuler() {
    const dpr = devicePixelRatio || 1;
    const g = this.rulerC.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#141518"; g.fillRect(0, 0, this.W, RULER_H);
    const d0 = this.d(0), d1 = this.d(this.W);
    const step = TICKS.find((s) => s * this.pps >= 80) || 1200;
    const minor = TICKS[Math.max(0, TICKS.indexOf(step) - 2)] || step / 5;
    g.fillStyle = "#3a3d44";
    for (let t = Math.floor(d0 / minor) * minor; t <= d1; t += minor) g.fillRect(Math.round(this.x(t)), RULER_H - 5, 1, 5);
    g.fillStyle = "#6b6f78";
    const dec = step < 0.01 ? 3 : step < 0.1 ? 2 : step < 1 ? 1 : 0;
    g.font = "500 10.5px -apple-system, system-ui, sans-serif"; g.textBaseline = "alphabetic";
    for (let t = Math.floor(d0 / step) * step; t <= d1; t += step) {
      const x = Math.round(this.x(t));
      g.fillRect(x, RULER_H - 11, 1, 11);
      g.fillStyle = C.dim; g.fillText(fmtTime(t, { dec }), x + 3, 12); g.fillStyle = "#6b6f78";
    }
    // frame ticks when zoomed far in
    const fps = this.app.fps || 0;
    if (fps && this.pps / fps > 14) {
      g.fillStyle = "rgba(61,217,193,.5)";
      for (let f = Math.floor(this.toRaw(d0) * fps); f / fps <= this.toRaw(d1); f++) g.fillRect(Math.round(this.x(this.toDisp(f / fps))), RULER_H - 3, 1, 3);
    }
    // notes
    for (const n of this.app.edit.notes) {
      const x = this.x(this.toDisp(n.t));
      if (x < -10 || x > this.W + 10) continue;
      g.fillStyle = C.yellow; g.beginPath(); g.moveTo(x, RULER_H); g.lineTo(x, RULER_H - 12); g.lineTo(x + 7, RULER_H - 9); g.lineTo(x, RULER_H - 6); g.fill();
    }
    g.fillStyle = C.line; g.fillRect(0, RULER_H - 1, this.W, 1);
  }

  drawOverview() {
    const dpr = devicePixelRatio || 1;
    const g = this.ovC.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#141518"; g.fillRect(0, 0, this.W, OV_H);
    const A = this.app, D = this.dispDur();
    if (!D) return;
    const k = this.W / D;
    // loudness of all mics (max), as bars
    const envs = A.mics.map((t) => A.peaks.get(t.id)?.env).filter(Boolean);
    if (envs.length) {
      g.fillStyle = "rgba(139,143,152,.55)";
      for (let x = 0; x < this.W; x++) {
        const r0 = this.edited ? A.map.outToRaw(x / k) : x / k, r1 = this.edited ? A.map.outToRaw((x + 1) / k) : (x + 1) / k;
        let m = 0;
        for (const e of envs) for (let f = Math.floor(r0 / ENV_HOP); f < Math.ceil(r1 / ENV_HOP) && f < e.length; f += 3) if (e[f] > m) m = e[f];
        const hh = Math.min(OV_H - 4, Math.sqrt(m) * 40);
        g.fillRect(x, (OV_H - hh) / 2, 1, hh);
      }
    }
    if (!this.edited) { g.fillStyle = "rgba(255,77,94,.85)"; for (const c of A.edit.cuts) g.fillRect(c.a * k, OV_H - 5, Math.max(1, (c.b - c.a) * k), 5); }
    else { g.fillStyle = C.red; for (const j of A.map.joins()) g.fillRect(j.out * k, OV_H - 5, 1, 5); }
    // listened so far
    g.fillStyle = "rgba(95,253,68,.55)";
    for (const [a, b] of A.listenedMerged()) { const xa = this.toDisp(a) * k, xb = this.toDisp(b) * k; g.fillRect(xa, 0, Math.max(1, xb - xa), 2); }
    // window
    const xa = this.t0 * k, xb = (this.t0 + this.W / this.pps) * k;
    g.strokeStyle = "rgba(255,255,255,.75)"; g.lineWidth = 1; g.strokeRect(xa + 0.5, 0.5, Math.max(3, xb - xa) - 1, OV_H - 1);
    g.fillStyle = "rgba(255,255,255,.07)"; g.fillRect(xa, 0, Math.max(3, xb - xa), OV_H);
  }

  /** playhead + hover line (cheap, every frame) */
  drawOverlay() {
    const dpr = devicePixelRatio || 1;
    const g = this.overC.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, this.W, this.H);
    const raw = this.app.rawNow();
    const px = this.x(this.toDisp(raw));
    if (this.hover && !this.drag) { g.fillStyle = "rgba(255,255,255,.28)"; g.fillRect(Math.round(this.hover.x), 0, 1, this.H); }
    if (this.drag?.guide !== undefined) { g.fillStyle = C.yellow; g.fillRect(Math.round(this.drag.guide), 0, 1, this.H); }
    if (px >= -2 && px <= this.W + 2) { g.fillStyle = "#fff"; g.fillRect(Math.round(px), 0, 1.5, this.H); }
    // ruler playhead knob + hover time
    this.drawRuler();
    const r = this.rulerC.getContext("2d");
    r.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (px >= -8 && px <= this.W + 8) { r.fillStyle = "#fff"; r.beginPath(); r.moveTo(px - 6, 0); r.lineTo(px + 7, 0); r.lineTo(px + 0.5, 9); r.fill(); r.fillRect(Math.round(px), 0, 1.5, RULER_H); }
    if (this.hover) {
      const t = this.hover.d;
      const s = fmtTime(t, { dec: this.pps > 300 ? 3 : 2 });
      r.font = "600 10.5px -apple-system, system-ui, sans-serif";
      const w = r.measureText(s).width + 8;
      const x = clamp(this.hover.x - w / 2, 0, this.W - w);
      r.fillStyle = "rgba(10,10,12,.9)"; r.fillRect(x, 13, w, 13);
      r.fillStyle = C.text; r.fillText(s, x + 4, 23);
    }
    this.clock.textContent = this.edited ? `edit ${fmtTime(this.toDisp(raw), { dec: 2 })}` : fmtTime(raw, { dec: 2 });
    // meters
    const lv = this.app.engine.levels();
    for (const L of this.lanes) if (L.meter) { const v = lv[L.ref.id] || 0; L.meter.style.width = Math.min(100, Math.sqrt(v) * 100) + "%"; L.meter.classList.toggle("hot", v > 0.9); }
  }

  /** called every animation frame by the app */
  tick(playing) {
    if (playing && this.follow && !this.drag) {
      const x = this.x(this.toDisp(this.app.rawNow()));
      if (x > this.W * 0.94 || x < 0) { this.t0 = this.toDisp(this.app.rawNow()) - (this.W * 0.08) / this.pps; this.clampView(); this.draw(); return; }
    }
    this.drawOverlay();
  }

  // ------------------------------------------------------------ hit testing + snapping

  laneAt(y) { return this.lanes.find((L) => y >= L.y && y < L.y + L.h) || null; }

  hit(x, y) {
    const A = this.app, L = this.laneAt(y);
    const res = { lane: L, d: this.d(x) };
    const raw = this.toRaw(res.d);
    res.raw = raw;
    if (!this.edited) {
      for (const c of A.edit.cuts) {
        const xa = this.x(c.a), xb = this.x(c.b);
        if (Math.abs(x - xa) <= 5 && (xb - xa > 10 || x <= xa)) return { ...res, kind: "cut-edge", id: c.id, edge: "a" };
        if (Math.abs(x - xb) <= 5) return { ...res, kind: "cut-edge", id: c.id, edge: "b" };
      }
      if (L?.kind === "mic") {
        for (const m of A.edit.mutes) {
          if (m.track !== L.ref.id) continue;
          if (Math.abs(x - this.x(m.a)) <= 4) return { ...res, kind: "mute-edge", id: m.id, edge: "a" };
          if (Math.abs(x - this.x(m.b)) <= 4) return { ...res, kind: "mute-edge", id: m.id, edge: "b" };
        }
        const m = A.edit.mutes.find((m) => m.track === L.ref.id && raw >= m.a && raw <= m.b);
        if (m) return { ...res, kind: "mute", id: m.id };
      }
      const c = A.edit.cuts.find((c) => raw >= c.a && raw <= c.b);
      if (c) return { ...res, kind: "cut", id: c.id };
    } else {
      for (const j of A.map.joins()) {
        if (Math.abs(x - this.x(j.out)) <= 5) { const c = A.cutBetween(j.rawA, j.rawB); if (c) return { ...res, kind: "join", id: c.id }; }
      }
    }
    if (L?.kind === "words") {
      const W = A.words();
      const i = lowerBound(W, (w) => w.e > raw);
      if (i < W.length && W[i].s <= raw) return { ...res, kind: "word", i };
    }
    return { ...res, kind: "empty" };
  }

  snap(x, { exclude = null, alt = false } = {}) {
    const on = this.snapOn !== alt;
    if (!on) return { x, d: this.d(x), snapped: false };
    const A = this.app, cand = [];
    const d0 = this.d(x - 9), d1 = this.d(x + 9);
    cand.push(this.toDisp(A.rawNow()));
    if (A.sel) cand.push(this.toDisp(A.sel.a), this.toDisp(A.sel.b));
    for (const s of A.edit.splits) cand.push(this.toDisp(s));
    if (!this.edited) for (const c of A.edit.cuts) if (c.id !== exclude) cand.push(c.a, c.b);
    const W = A.words();
    const r0 = this.toRaw(d0), r1 = this.toRaw(d1);
    for (let i = Math.max(0, lowerBound(W, (w) => w.e > r0) - 1); i < W.length && W[i].s < r1 + 0.5; i++) cand.push(this.toDisp(W[i].s), this.toDisp(W[i].e));
    let best = null, bd = 8;
    for (const c of cand) { const dx = Math.abs(this.x(c) - x); if (dx < bd) { bd = dx; best = c; } }
    return best === null ? { x, d: this.d(x), snapped: false } : { x: this.x(best), d: best, snapped: true };
  }

  // ------------------------------------------------------------ pointer

  bindPointer() {
    const A = this.app;
    const rel = (e, el) => { const r = el.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

    // lanes
    const cv = this.overC;
    cv.addEventListener("pointermove", (e) => {
      const p = rel(e, cv);
      if (this.drag) return this.onDrag(e, p);
      const ht = this.hit(p.x, p.y);
      this.hover = { x: p.x, y: p.y, d: ht.d, cut: ht.kind === "cut" || ht.kind === "cut-edge" || ht.kind === "join" ? ht.id : null };
      cv.style.cursor = ht.kind === "cut-edge" || ht.kind === "mute-edge" ? "col-resize" : ht.kind === "join" ? "pointer" : ht.kind === "word" ? "pointer" : "text";
      this.showTip(e, ht);
      this.requestDraw();
    });
    cv.addEventListener("pointerleave", () => { this.hover = null; this.tip.classList.add("hidden"); this.requestDraw(); });
    cv.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      cv.setPointerCapture(e.pointerId);
      const p = rel(e, cv), ht = this.hit(p.x, p.y);
      this.tip.classList.add("hidden");
      if (ht.kind === "cut-edge") {
        const c = A.edit.cuts.find((x) => x.id === ht.id);
        this.drag = { kind: "cut-edge", id: ht.id, edge: ht.edge, from: c[ht.edge], started: false, x0: p.x };
      } else if (ht.kind === "mute-edge") {
        const m = A.edit.mutes.find((x) => x.id === ht.id);
        this.drag = { kind: "mute-edge", id: ht.id, edge: ht.edge, from: m[ht.edge], started: false, x0: p.x };
      } else {
        const sp = this.snap(p.x, { alt: e.altKey });
        this.drag = { kind: "select", x0: p.x, d0: sp.d, lane: ht.lane?.id || null, ht, shift: e.shiftKey };
      }
    });
    cv.addEventListener("pointerup", (e) => {
      const d = this.drag;
      this.drag = null;
      if (!d) return;
      const p = rel(e, cv);
      if (d.kind === "select") {
        if (Math.abs(p.x - d.x0) < 3) this.onClick(e, d.ht);
        else A.selectionDone("timeline");
      } else if (d.kind === "cut-edge" && d.started) A.cmd.cutEdgeDone(d.id, d.edge, d.from, "timeline-drag");
      else if (d.kind === "mute-edge" && d.started) A.cmd.muteEdgeDone(d.id, d.edge, d.from);
      this.requestDraw();
    });
    cv.addEventListener("dblclick", (e) => {
      const p = rel(e, cv), ht = this.hit(p.x, p.y);
      if (ht.kind === "cut" || ht.kind === "join" || ht.kind === "cut-edge") A.openRefine(ht.id, "timeline-dblclick");
      else if (ht.kind === "word") A.cmd.fixWords(A.activeT, ht.i, ht.i, "timeline");
    });
    cv.addEventListener("contextmenu", (e) => { e.preventDefault(); const p = rel(e, cv); this.contextMenu(e, this.hit(p.x, p.y)); });
    cv.addEventListener("wheel", (e) => this.onWheel(e, rel(e, cv).x), { passive: false });

    // ruler: scrub the playhead
    const rc = this.rulerC;
    rc.addEventListener("pointerdown", (e) => {
      e.preventDefault(); rc.setPointerCapture(e.pointerId);
      const from = A.rawNow();
      const go = (ev) => { const x = rel(ev, rc).x; const raw = this.toRaw(clamp(this.d(x), 0, this.dispDur())); A.scrubTo(raw); };
      go(e);
      const mv = (ev) => go(ev);
      const up = () => { rc.removeEventListener("pointermove", mv); rc.removeEventListener("pointerup", up); A.scrubDone(from); };
      rc.addEventListener("pointermove", mv); rc.addEventListener("pointerup", up);
    });
    rc.addEventListener("pointermove", (e) => { const x = rel(e, rc).x; this.hover = { x, y: 0, d: this.d(x) }; this.drawOverlay(); });
    rc.addEventListener("pointerleave", () => { this.hover = null; this.drawOverlay(); });
    rc.addEventListener("wheel", (e) => this.onWheel(e, rel(e, rc).x), { passive: false });

    // overview: drag the window
    const oc = this.ovC;
    oc.addEventListener("pointerdown", (e) => {
      e.preventDefault(); oc.setPointerCapture(e.pointerId);
      const k = this.W / this.dispDur(), vis = this.W / this.pps;
      const go = (ev) => { const x = rel(ev, oc).x; this.t0 = x / k - vis / 2; this.clampView(); this.requestDraw(); };
      go(e);
      const mv = (ev) => go(ev);
      const up = () => { oc.removeEventListener("pointermove", mv); oc.removeEventListener("pointerup", up); };
      oc.addEventListener("pointermove", mv); oc.addEventListener("pointerup", up);
    });
  }

  onWheel(e, x) {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) { this.zoomBy(Math.exp(-e.deltaY * 0.0065), x); return; }
    const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey || !e.altKey ? e.deltaY : 0;
    if (e.altKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) { this.lanesWrap.scrollTop += e.deltaY; return; }
    this.t0 += dx / this.pps;
    this.clampView(); this.requestDraw();
  }

  onDrag(e, p) {
    const A = this.app, d = this.drag;
    if (d.kind === "select") {
      const sp = this.snap(p.x, { alt: e.altKey });
      d.guide = sp.snapped ? sp.x : undefined;
      let a = Math.min(d.d0, sp.d), b = Math.max(d.d0, sp.d);
      a = clamp(a, 0, this.dispDur()); b = clamp(b, 0, this.dispDur());
      A.setSel({ a: this.toRaw(a), b: this.toRaw(b), lane: d.lane, src: "timeline" });
      this.autoScroll(p.x);
    } else if (d.kind === "cut-edge" || d.kind === "mute-edge") {
      if (!d.started && Math.abs(p.x - d.x0) < 2) return;
      if (!d.started) { d.started = true; A.history.push(d.kind === "cut-edge" ? "Move a cut edge" : "Move a mute edge"); }
      const sp = this.snap(p.x, { exclude: d.id, alt: e.altKey });
      d.guide = sp.snapped ? sp.x : undefined;
      if (d.kind === "cut-edge") A.cmd.cutEdgeLive(d.id, d.edge, sp.d);
      else A.cmd.muteEdgeLive(d.id, d.edge, sp.d);
      A.engine.scrub(sp.d);
      this.autoScroll(p.x);
    }
    this.hover = { x: p.x, y: p.y, d: this.d(p.x) };
    this.requestDraw();
  }

  autoScroll(x) {
    const edge = 30;
    if (x < edge) this.t0 -= (edge - x) / this.pps * 0.3;
    else if (x > this.W - edge) this.t0 += (x - this.W + edge) / this.pps * 0.3;
    else return;
    this.clampView();
  }

  onClick(e, ht) {
    const A = this.app;
    if (ht.kind === "word") { A.selectWords(A.activeT, ht.i, ht.i, "timeline"); A.seek(A.words()[ht.i].s, "timeline-word"); return; }
    if (ht.kind === "cut" || ht.kind === "join") {
      const c = A.edit.cuts.find((x) => x.id === ht.id);
      if (c) { A.setSel({ a: c.a, b: c.b, cut: c.id, src: "timeline" }); A.seek(this.edited ? c.b : c.a, "timeline-cut"); return; }
    }
    if (ht.kind === "mute") { const m = A.edit.mutes.find((x) => x.id === ht.id); A.setSel({ a: m.a, b: m.b, lane: ht.lane.id, mute: m.id, src: "timeline" }); return; }
    if (e.shiftKey && A.sel) { A.setSel({ a: Math.min(A.sel.a, ht.raw), b: Math.max(A.sel.b, ht.raw), lane: A.sel.lane, src: "timeline" }); return; }
    if (A.edit.splits.length && ht.lane && ht.lane.kind !== "words" && !this.edited) {
      // after splitting, clicking selects the piece between two splits (Delete then cuts it)
      const [a, b] = A.pieceAt(ht.raw);
      A.setSel({ a, b, lane: ht.lane.id, src: "timeline-piece" });
      A.seek(ht.raw, "timeline");
      return;
    }
    A.setSel(null);
    A.seek(this.toRaw(this.snap(this.x(ht.d), { alt: e.altKey }).d), "timeline");
  }

  showTip(e, ht) {
    const A = this.app;
    let s = "";
    if (ht.kind === "cut" || ht.kind === "cut-edge" || ht.kind === "join") {
      const c = A.edit.cuts.find((x) => x.id === ht.id);
      if (c) s = `Cut ${fmtTime(c.a, { dec: 2 })} – ${fmtTime(c.b, { dec: 2 })} (${fmtDur(c.b - c.a)}) · ${c.label ? escapeHtml(c.label) : c.via === "text" ? "from the transcript" : c.via === "suggest" ? "suggestion" : "timeline"}${c.n ? " · fine-tuned" : ""}<br><span class=dim>${ht.kind === "cut-edge" ? "drag to move this edge" : "double-click to fine-tune"}</span>`;
    } else if (ht.kind === "mute" || ht.kind === "mute-edge") s = `This mic is muted here (${A.mics.length > 2 ? "the others keep" : "the other keeps"} playing)<br><span class=dim>drag the edges · right-click to unmute</span>`;
    else if (ht.kind === "word") { const w = A.words()[ht.i]; s = `“${A.fixMap().get(ht.i)?.to || w.w}” ${fmtTime(w.s, { dec: 2 })} – ${fmtTime(w.e, { dec: 2 })}${w.src === "est" ? " <span class=dim>(estimated timing)</span>" : ""}`; }
    if (!s) { this.tip.classList.add("hidden"); return; }
    this.tip.innerHTML = s;
    this.tip.classList.remove("hidden");
    const r = this.root.getBoundingClientRect();
    this.tip.style.left = clamp(e.clientX - r.left + 14, 0, r.width - 280) + "px";
    this.tip.style.top = Math.max(0, e.clientY - r.top - 48) + "px";
  }

  contextMenu(e, ht) {
    const A = this.app, items = [];
    const at = { x: e.clientX, y: e.clientY };
    const key = (id) => A.keymap.label(id);
    if (ht.kind === "cut" || ht.kind === "cut-edge" || ht.kind === "join") {
      items.push({ label: "Fine-tune this cut…", hint: key("fineTune"), run: () => A.openRefine(ht.id, "timeline-menu") });
      items.push({ label: "Bring this part back", hint: key("restore"), run: () => A.cmd.removeCut(ht.id, "timeline-menu") });
      items.push("-");
    }
    if (ht.kind === "mute" || ht.kind === "mute-edge") items.push({ label: "Unmute here", run: () => A.cmd.removeMute(ht.id, "timeline-menu") }, "-");
    if (A.sel && A.sel.b > A.sel.a) {
      items.push({ header: `Selection · ${fmtDur(A.sel.b - A.sel.a)}` });
      items.push({ label: "Cut", hint: key("cut"), run: () => A.cmd.cutSelection("timeline-menu") });
      items.push({ label: "Bring back", hint: key("restore"), run: () => A.cmd.restoreSelection("timeline-menu") });
      items.push({ label: "Play", hint: key("playSel"), run: () => A.cmd.playSelection() });
      for (const t of A.mics) items.push({ label: `Mute ${t.label}'s mic here`, run: () => A.cmd.muteSelection(t.id, "timeline-menu") });
      if (A.camGroups.length > 1) {
        items.push("-", { header: "Camera here" });
        items.push({ label: "Auto (whoever talks)", run: () => A.cmd.setCam("auto", "timeline-menu") });
        items.push({ label: "Side by side", run: () => A.cmd.setCam("both", "timeline-menu") });
        for (const c of A.camGroups) items.push({ label: c.label, run: () => A.cmd.setCam(c.id, "timeline-menu") });
        if (A.edit.cams.some((c) => c.b > A.sel.a && c.a < A.sel.b)) items.push({ label: "Use the whole-video setting", run: () => A.cmd.setCam("default", "timeline-menu") });
      }
      items.push("-");
    }
    items.push({ label: "Split here", hint: key("split"), run: () => { A.seek(ht.raw, "menu"); A.cmd.split("timeline-menu"); } });
    items.push({ label: "Add a note here…", hint: key("note"), run: () => { A.seek(ht.raw, "menu"); A.cmd.addNote("timeline-menu"); } });
    const sign = (o) => (o ? `${o > 0 ? "+" : "−"}${Math.abs(o) >= 60 ? fmtTime(Math.abs(o), { dec: 1 }) : `${Math.abs(o).toFixed(2)} s`}` : "");
    const nearest = (list, a, b) => list.reduce((best, x) => { const d = ht.raw < a(x) ? a(x) - ht.raw : ht.raw > b(x) ? ht.raw - b(x) : 0; return !best || d < best.d ? { x, d } : best; }, null)?.x;
    if (ht.lane?.kind === "cam") {
      // the take under the pointer (or the nearest one)
      const cams = ht.lane.group?.cams || [ht.lane.ref];
      const c = nearest(cams, (x) => x.offset, (x) => x.offset + (x.duration || 0)) || ht.lane.ref;
      const tk = A.takeName(c.file);
      items.push("-", { label: `Line up ${c.label}'s camera${tk ? ` (${tk})` : ""} with the sound`, run: () => A.syncCameras({ only: c.id }) });
      items.push({ label: `Move ${c.label}'s camera${tk ? ` (${tk})` : ""} in time…`, hint: sign(c.offset), run: () => A.cmd.nudgeCam(c) });
    }
    if (ht.lane?.kind === "mic") {
      const t = ht.lane.ref;
      if (t.takes) {
        const p = nearest(t.parts, (x) => x.offset, (x) => x.offset + x.src.duration);
        items.push("-", { label: `Move ${t.label}'s ${A.takeName(p.file)} in time…`, hint: sign(p.offset), run: () => A.cmd.nudgeTrack(t, p) });
        items.push({ label: `Place ${t.label}'s takes again (from the conversation)`, run: () => A.arrangeTakes({ only: t.id }) });
      } else {
        const p = t.parts?.[0];
        const what = p?.fromVideo ? "video" : p && A.partners.get(p.file) ? "recording" : "mic";
        items.push("-", { label: `Move ${ht.lane.label}'s ${what} in time…`, hint: sign(t.offset), run: () => A.cmd.nudgeTrack(t) });
      }
    }
    menu(at, items);
  }
}
