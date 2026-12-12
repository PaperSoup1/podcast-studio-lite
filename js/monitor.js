// The video side: the monitor (exactly what the export will show: the chosen camera, or all of them side by side, and
// the captions), automatic camera switching, and the filmstrip pictures for the timeline.
import { h, clamp, lowerBound } from "./util.js";
import { HOP } from "./timing.js";
import { icon } from "./icons.js";

// ---------------------------------------------------------------- thumbnails

export class Thumbnailer {
  constructor(url, { width = 112, onReady } = {}) {
    this.v = document.createElement("video");
    this.v.muted = true; this.v.preload = "auto"; this.v.playsInline = true;
    this.v.src = url;
    this.w = width; this.h = Math.round(width * 9 / 16);
    this.cache = new Map();
    this.queue = new Map();      // key -> t (insertion order = request order)
    this.onReady = onReady;
    this.busy = false;
    this.v.addEventListener("loadedmetadata", () => { this.h = Math.round(this.w * (this.v.videoHeight || 9) / (this.v.videoWidth || 16)); this._next(); });
  }
  /** cached frame near t (quantized by q seconds), else null + queued */
  get(t, q) {
    const key = Math.round(t / q) * q;
    const k = key.toFixed(3);
    const hit = this.cache.get(k);
    if (hit) { this.cache.delete(k); this.cache.set(k, hit); return hit; }
    if (!this.queue.has(k)) { this.queue.set(k, key); this._next(); }
    return this.nearest(t);
  }
  nearest(t) {
    let best = null, bd = Infinity;
    for (const [k, bm] of this.cache) { const d = Math.abs(parseFloat(k) - t); if (d < bd) { bd = d; best = bm; } }
    return bd < 30 ? best : null;
  }
  /** forget queued frames the timeline no longer shows */
  keepOnly(t0, t1) { for (const [k, t] of this.queue) if (t < t0 || t > t1) this.queue.delete(k); }
  async _next() {
    if (this.busy || !this.queue.size || this.v.readyState < 1) return;
    this.busy = true;
    try {
      while (this.queue.size) {
        const entries = [...this.queue.entries()];
        const [k, t] = entries[entries.length - 1];       // newest request first (what the user looks at now)
        this.queue.delete(k);
        await this._seek(t);
        const c = document.createElement("canvas");
        c.width = this.w; c.height = this.h;
        c.getContext("2d").drawImage(this.v, 0, 0, this.w, this.h);
        this.cache.set(k, c);
        while (this.cache.size > 700) this.cache.delete(this.cache.keys().next().value);
        this.onReady?.();
      }
    } catch (e) { console.warn("thumb", e); }
    this.busy = false;
  }
  _seek(t) {
    return new Promise((res) => {
      const v = this.v;
      const done = () => { v.removeEventListener("seeked", done); clearTimeout(to); res(); };
      const to = setTimeout(done, 1500);
      v.addEventListener("seeked", done);
      v.currentTime = clamp(t, 0, (v.duration || 1) - 0.05);
    });
  }
}

// ---------------------------------------------------------------- automatic camera choice (who's talking)

/**
 * @param envs loudness per mic track; trackCam[k] = camera id for mic k (or null)
 * -> [{a,b,cam}] covering [0,duration]; short shots are merged away (min 2 s)
 */
export function autoCamPlan(envs, thrs, trackCam, duration, camIds, { win = 0.5, minShot = 2.2 } = {}) {
  if (camIds.length <= 1 || !envs.length) return [{ a: 0, b: duration, cam: camIds[0] || null }];
  const step = Math.round(win / HOP), nWin = Math.ceil(duration / win);
  const pick = [];
  let cur = trackCam.find(Boolean) || camIds[0];
  for (let w = 0; w < nWin; w++) {
    const f0 = w * step, f1 = f0 + step;
    const lv = envs.map((e, k) => {
      let s = 0, n = 0;
      for (let f = f0; f < f1 && f < e.length; f++) { s += e[f]; n++; }
      return n ? s / n / (thrs[k] || 1e-4) : 0;
    });
    let k = 0;
    for (let i = 1; i < lv.length; i++) if (lv[i] > lv[k]) k = i;
    const second = Math.max(1e-6, ...lv.filter((_, i) => i !== k));
    if (lv[k] > 1.5 && lv[k] / second > 1.6 && trackCam[k]) cur = trackCam[k];
    pick.push(cur);
  }
  // runs
  let runs = [];
  for (let w = 0; w < pick.length; w++) {
    const l = runs[runs.length - 1];
    if (l && l.cam === pick[w]) l.b = Math.min(duration, (w + 1) * win);
    else runs.push({ a: w * win, b: Math.min(duration, (w + 1) * win), cam: pick[w] });
  }
  // merge short shots into the shot before (or after)
  let changed = true;
  while (changed && runs.length > 1) {
    changed = false;
    for (let i = 0; i < runs.length; i++) {
      if (runs[i].b - runs[i].a >= minShot) continue;
      const tgt = i > 0 ? i - 1 : i + 1;
      runs[tgt].a = Math.min(runs[tgt].a, runs[i].a); runs[tgt].b = Math.max(runs[tgt].b, runs[i].b);
      runs.splice(i, 1);
      const out = [];
      for (const r of runs) { const l = out[out.length - 1]; if (l && l.cam === r.cam) l.b = r.b; else out.push(r); }
      runs = out;
      changed = true;
      break;
    }
  }
  return runs;
}

export function camAt(plan, overrides, raw) {
  const o = overrides.find((c) => raw >= c.a && raw < c.b);
  if (o) return { cam: o.cam, override: true };
  const i = lowerBound(plan, (p) => p.b > raw);
  return { cam: plan[Math.min(i, plan.length - 1)]?.cam || null, override: false };
}

// ---------------------------------------------------------------- program monitor

export class Monitor {
  /** cams: [{id, url, offset, label, color}] */
  constructor(root, cams, { engine, captionsEl }) {
    this.root = root; this.engine = engine;
    this.stage = h("div.stage");
    this.cams = cams.map((c) => {
      const mk = () => { const v = h("video", { muted: true, playsInline: true, preload: "auto" }); v.muted = true; v.src = c.url; return v; };
      const els = [mk(), mk()];
      const box = h("div.cam", { "data-cam": c.id }, els, h("div.cam-label", { style: { "--c": c.color } }, c.label));
      els[1].classList.add("standby");
      this.stage.append(box);
      return { ...c, els, box, active: 0, prepared: -1, seekBusy: false };
    });
    if (!this.cams.length) this.stage.append(h("div.audio-only", icon("wave", 40), h("div", "Audio only")));
    this.flash = h("div.cut-flash", h("span", "In a cut"));
    this.stage.append(captionsEl, this.flash);
    this.root.append(this.stage);
    this.shown = "";
    // the picture keeps the shape of the sharpest camera (16:9 when unknown), like the exported video
    const k0 = cams.reduce((b, c, k) => ((c.height || 0) > (cams[b].height || 0) ? k : b), 0);
    const c0 = cams[k0];
    this.aspect = c0?.width && c0?.height ? c0.width / c0.height : 16 / 9;
    if (c0 && !(c0.width && c0.height)) this.cams[k0].els[0].addEventListener("loadedmetadata", (e) => { const v = e.target; if (v.videoWidth) { this.aspect = v.videoWidth / v.videoHeight; this.fit(); } }, { once: true });
    new ResizeObserver(() => this.fit()).observe(root);
  }

  fit() {
    const W = this.root.clientWidth, H = this.root.clientHeight;
    if (!W || !H) return;
    let w = W, hh = W / this.aspect;
    if (hh > H) { hh = H; w = H * this.aspect; }
    this.stage.style.width = `${Math.floor(w)}px`;
    this.stage.style.height = `${Math.floor(hh)}px`;
    this.stage.style.setProperty("--stage-h", `${Math.floor(hh)}px`);
  }

  /** call every animation frame. camsAt(raw) -> the camera files the result shows then */
  frame(raw, playing, { camsAt, inCut }) {
    const want = this.cams.length ? camsAt(raw) : [];
    const key = want.join(",");
    if (key !== this.shown) {
      this.shown = key;
      this.stage.dataset.n = String(Math.min(want.length, 9));
      for (const c of this.cams) {
        const i = want.indexOf(c.id);
        c.box.classList.toggle("off", i < 0);
        c.box.style.order = String(i < 0 ? 99 : i);
      }
    }
    this.flash.classList.toggle("on", !!inCut);
    for (const c of this.cams) this._sync(c, raw, playing);
  }

  _sync(c, raw, playing) {
    const eng = this.engine;
    const t = raw - (c.offset || 0);
    let el = c.els[c.active];
    // a take that isn't running now (and won't for a while) rests: no decoding in the background
    if (c.duration && (t < -3 || t > c.duration + 1)) {
      for (const e of c.els) if (!e.paused) e.pause();
      c.prepared = -1;
      return;
    }
    // stopped, or a camera that starts in a moment: its picture waits at the right frame (the first one, until then)
    if (!playing || t < 0) {
      for (const e of c.els) if (!e.paused) e.pause();
      c.prepared = -1;
      const tt = clamp(t, 0, (el.duration || 1e9) - 0.01);
      if (!c.seekBusy && Math.abs(el.currentTime - tt) > 0.02 && el.readyState >= 1) {
        c.seekBusy = true;
        el.currentTime = tt;
        const done = () => { c.seekBusy = false; el.removeEventListener("seeked", done); };
        el.addEventListener("seeked", done);
        setTimeout(done, 400);
      }
      return;
    }
    const fast = eng.rate !== 1 && !eng.preview;
    if (!fast) {
      // get the standby player ready at the start of the next piece, swap at the join
      const j = eng.nextJoin();
      const other = c.els[1 - c.active];
      if (j && c.prepared !== j.piece) {
        c.prepared = j.piece;
        other.pause();
        other.currentTime = clamp(j.to - (c.offset || 0), 0, (other.duration || 1e9) - 0.01);
      }
      const p = eng.pieceNow();
      if (c.prepared >= 0 && p === c.prepared) {
        other.playbackRate = 1;
        other.play().catch(() => {});
        other.classList.remove("standby");
        el.classList.add("standby");
        el.pause();
        c.active = 1 - c.active;
        c.prepared = -1;
        el = other;
      }
    }
    const rate = fast ? eng.rate : 1;
    if (el.paused && el.readyState >= 2) el.play().catch(() => {});
    const d = el.currentTime - t;
    if (Math.abs(d) > 0.35) { el.currentTime = clamp(t + 0.04, 0, (el.duration || 1e9) - 0.01); el.playbackRate = rate; }
    else if (Math.abs(d) > 0.03) el.playbackRate = rate * clamp(1 - d * 1.5, 0.85, 1.15);
    else if (el.playbackRate !== rate) el.playbackRate = rate;
  }

  /** current frame of the camera that's on screen (for the timeline preview etc.) */
  activeVideo(camId) { const c = this.cams.find((x) => x.id === camId) || this.cams[0]; return c ? c.els[c.active] : null; }
}
