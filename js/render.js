// The finished video (or the sound alone), made in the browser from the original files. Everything is applied the
// way the preview shows it: the cuts with their crossfades, the cameras (automatic switching, all side by side or
// one camera, any part where a camera was picked by hand, and each camera's takes where they ran), mic mutes, voice
// volumes and the captions.
// Decoding and encoding use the browser's own video engine (WebCodecs) through Mediabunny (MPL-2.0), loaded the
// first time something is exported.
import { APP_NAME, APP_VERSION } from "./version.js";
import { editedAudio } from "./export.js";
import { wrapLines, baseDir, visualOrder, gap } from "./captions.js";
import { lowerBound } from "./util.js";

const MEDIABUNNY = "https://cdn.jsdelivr.net/npm/mediabunny@1.66.7/dist/bundles/mediabunny.min.mjs";
let mbPromise = null;
export const loadMediabunny = () => (mbPromise ||= import(MEDIABUNNY).catch((e) => {
  mbPromise = null;                                       // the next try downloads it again
  console.warn("video maker", e);
  throw Object.assign(new Error(navigator.onLine === false
    ? "You're offline. The part of the app that makes video files is downloaded the first time you export: connect to the internet and try again."
    : "The part of the app that makes video files couldn't be downloaded. Check the internet connection and try again."), { network: true });
}));

export const QUALITIES = [
  { id: "medium", label: "Standard", key: "QUALITY_MEDIUM" },
  { id: "high", label: "High", key: "QUALITY_HIGH" },
  { id: "very-high", label: "Best", key: "QUALITY_VERY_HIGH" },
];

/** output sizes offered for a source of w×h (16:9 when unknown); never larger than the source */
export function sizeChoices(w, h) {
  const ar = w && h ? w / h : 16 / 9;
  const even = (x) => Math.max(2, Math.round(x / 2) * 2);
  const out = [];
  for (const H of [2160, 1440, 1080, 720, 480]) {
    if (h && H > h) continue;
    out.push({ id: `${H}p`, label: `${H}p`, w: even(H * ar), h: H });
  }
  if (!out.length) out.push({ id: "source", label: `${h}p`, w: even(w), h: even(h) });
  return out;
}

/**
 * rough file size (bytes) of an export, for the export window. The browser's encoder doesn't hit the target bitrate
 * exactly, so the estimate is corrected by how far off the last exports on this computer were (sizeRatio).
 */
export async function estimateBytes({ width, height, quality, seconds, video = true, raw = false }) {
  let vb = 0, ab = 192e3;
  try {
    const MB = await loadMediabunny();
    const q = MB[QUALITIES.find((x) => x.id === quality)?.key || "QUALITY_HIGH"];
    if (video) vb = q._toVideoBitrate("avc", width, height);
    ab = q._toAudioBitrate?.("aac") || ab;
  } catch {
    if (video) vb = width * height * 3;
  }
  const k = raw || !video ? 1 : sizeRatio();
  return ((vb * k + ab) * seconds) / 8;
}
export function sizeRatio() { const r = parseFloat(localStorage.getItem("psl.sizeRatio")); return r > 0.3 && r < 4 ? r : 1.3; }
/** after an export: remember how big it came out compared with the plain estimate */
export function learnSizeRatio(actual, rawEstimate, audioBytes) {
  const v = rawEstimate - audioBytes;
  if (!(actual > 0) || !(v > 0)) return;
  const r = Math.min(4, Math.max(0.3, (actual - audioBytes) / v));
  localStorage.setItem("psl.sizeRatio", String(Math.round((sizeRatio() * 0.4 + r * 0.6) * 1000) / 1000));
}

// ---------------------------------------------------------------- captions drawn into the picture

const CAP_SIZE = { s: 0.036, m: 0.048, l: 0.062, xl: 0.078 };
const CAP_HI = { yellow: "#ffc93c", green: "#5ffd44", blue: "#7cc0ff" };

/** the caption group on screen at raw t (same rule as the preview) */
function captionAt(groups, raw) {
  if (!groups.length) return null;
  const g = groups[lowerBound(groups, (x) => x.hold > raw)];
  return g && raw >= g.a - 0.05 ? g : null;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function drawCaption(ctx, g, raw, style, W, H) {
  const fs = Math.round(H * (CAP_SIZE[style.size] || CAP_SIZE.m));
  ctx.font = `750 ${fs}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  const lines = wrapLines(g.items, style.maxChars, style.lines);
  const lh = Math.round(fs * 1.25), padX = Math.round(fs * 0.42), padY = Math.round(fs * 0.1), gapY = Math.round(fs * 0.16);
  const rowH = lh + padY * 2;
  const blockH = lines.length * rowH + (lines.length - 1) * gapY;
  let y = style.pos === "top" ? H * 0.07 : style.pos === "middle" ? (H - blockH) / 2 : H * 0.93 - blockH;
  const hi = style.hi !== "none" ? CAP_HI[style.hi] : null;
  const dir = baseDir(g.items.map((x) => x.text));                   // the line reads in its sentence's direction
  for (const line of lines) {
    const words = line.map((it) => (style.upper ? it.text.toUpperCase() : it.text));
    const space = ctx.measureText(" ").width;
    const widths = words.map((w) => ctx.measureText(w).width);
    const ord = visualOrder(words, dir);                             // left to right on screen: Arabic / Hebrew runs reversed
    const gaps = ord.map((k, v) => (v ? (gap(words[Math.min(k, ord[v - 1])], words[Math.max(k, ord[v - 1])]) ? space : 0) : 0));
    const tw = widths.reduce((s, x) => s + x, 0) + gaps.reduce((s, x) => s + x, 0);
    const x0 = (W - tw) / 2;
    if (style.box) {
      ctx.fillStyle = "rgba(0,0,0,0.62)";
      roundRect(ctx, x0 - padX, y, tw + padX * 2, rowH, Math.round(fs * 0.22));
      ctx.fill();
    }
    let x = x0;
    ord.forEach((j, v) => {
      const it = line[j];
      x += gaps[v];
      const now = hi && raw >= it.s - 0.03 && raw < Math.max(it.e, it.s + 0.12);
      if (!style.box) { ctx.shadowColor = "rgba(0,0,0,0.9)"; ctx.shadowBlur = Math.round(fs * 0.25); ctx.shadowOffsetY = Math.round(fs * 0.06); }
      ctx.fillStyle = now ? hi : "#ffffff";
      ctx.fillText(words[j], x, y + rowH / 2);
      ctx.shadowColor = "transparent"; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
      x += widths[j];
    });
    y += rowH + gapY;
  }
}

/** n pictures on a W x H frame: in a row up to 3, then 2 x 2, then 3 across, a shorter last row centered (the same as the preview) */
export function tiles(n, W, H) {
  if (n <= 1) return [{ x: 0, y: 0, w: W, h: H }];
  const gap = Math.max(2, Math.round(W * 0.003));
  const cols = n <= 3 ? n : n === 4 ? 2 : 3, rows = Math.ceil(n / cols);
  const w = (W - gap * (cols - 1)) / cols, h = (H - gap * (rows - 1)) / rows;
  const last = n - (rows - 1) * cols;
  return Array.from({ length: n }, (_, k) => {
    const r = Math.floor(k / cols);
    const shift = r === rows - 1 ? ((cols - last) * (w + gap)) / 2 : 0;
    return { x: (k % cols) * (w + gap) + shift, y: r * (h + gap), w, h };
  });
}

/** the middle of a W x H picture, cut to the shape of the tile it goes into */
function drawCover(ctx, pic, W, H, t) {
  const ta = t.w / t.h, sa = W / H;
  let sx = 0, sy = 0, sw = W, sh = H;
  if (ta < sa) { sw = H * ta; sx = (W - sw) / 2; } else { sh = W / ta; sy = (H - sh) / 2; }
  ctx.drawImage(pic, sx, sy, sw, sh, t.x, t.y, t.w, t.h);
}

// ---------------------------------------------------------------- the render

/**
 * opts: {video (false = sound only), which ("mix" or a mic id, for sound only), width, height, fps, quality,
 *        captions, loudness (a LOUDNESS id from export.js), writable (FileSystemWritableFileStream; null = in memory),
 *        onProgress({done, total, preview, measuring}), isCancelled()}
 * -> {blob (in memory only), mime, ext, seconds (time taken), frames, vcodec, acodec, sound (loudness report)}
 */
export async function renderEdit(A, opts) {
  const MB = await loadMediabunny();
  const { Input, BlobSource, ALL_FORMATS, CanvasSink, Output, Mp4OutputFormat, WebMOutputFormat, StreamTarget, BufferTarget,
    CanvasSource, AudioSampleSource, AudioSample, getFirstEncodableVideoCodec, getFirstEncodableAudioCodec } = MB;
  const t0 = performance.now();
  const { writable = null, onProgress, isCancelled } = opts;
  const withVideo = opts.video !== false && A.cams.length > 0;
  const W = opts.width, H = opts.height, fps = opts.fps || 30;
  const quality = MB[QUALITIES.find((x) => x.id === opts.quality)?.key || "QUALITY_HIGH"];
  const cancelled = () => isCancelled?.();

  // ---- codecs and file type
  let vcodec = null, format;
  if (withVideo) {
    vcodec = await getFirstEncodableVideoCodec(["avc", "vp9", "av1"], { width: W, height: H });
    if (!vcodec) throw new Error("This browser can't make video files at this size. Try a smaller size, or use Chrome or Edge on a computer.");
    format = vcodec === "avc" ? new Mp4OutputFormat({ fastStart: writable ? false : "in-memory" }) : new WebMOutputFormat();
  } else format = new Mp4OutputFormat({ fastStart: writable ? false : "in-memory" });
  const srcSr = A.mics.find((m) => opts.which == null || opts.which === "mix" || m.id === opts.which)?.src?.sr || 48000;
  const sr = srcSr === 44100 || srcSr === 48000 ? srcSr : 48000;
  const audio = editedAudio(A, { which: opts.which || "mix", isCancelled, sampleRate: sr, loudness: opts.loudness || "off", channels: 2 });
  const acodec = await getFirstEncodableAudioCodec(format.getSupportedAudioCodecs().filter((c) => c === "aac" || c === "opus"), { numberOfChannels: 2, sampleRate: sr });
  if (!acodec) throw new Error("This browser can't encode sound. Use Chrome or Edge on a computer.");
  const ext = format instanceof WebMOutputFormat ? "webm" : withVideo ? "mp4" : "m4a";

  const target = writable ? new StreamTarget(writable, { chunked: true }) : new BufferTarget();
  const output = new Output({ format, target });
  try { output.setMetadataTags({ title: A.project.name, comment: `${APP_NAME} ${APP_VERSION}`, date: new Date() }); } catch { /* optional */ }

  // ---- cameras in
  const cams = [];
  let canvas = null, ctx = null, videoSource = null;
  const closeAll = () => { for (const c of cams) { try { c.input.dispose?.(); } catch { /* closing */ } } };
  try {
    if (withVideo) {
      for (const c of A.cams) {
        const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(c.file) });
        const track = await input.getPrimaryVideoTrack();
        if (!track) continue;
        if (!(await track.canDecode())) throw new Error(`This browser can't read ${c.label}'s video (${c.file.name}).`);
        cams.push({ id: c.id, offset: c.offset || 0, input, sink: new CanvasSink(track, { width: W, height: H, fit: "cover", poolSize: 3 }), first: await track.getFirstTimestamp() });
      }
      if (!cams.length) throw new Error("None of the videos could be read.");
      canvas = document.createElement("canvas");
      canvas.width = W; canvas.height = H;
      ctx = canvas.getContext("2d", { alpha: false });
      videoSource = new CanvasSource(canvas, { codec: vcodec, quality });
      output.addVideoTrack(videoSource, { frameRate: fps });
    }
    const audioSource = new AudioSampleSource({ codec: acodec, quality });
    output.addAudioTrack(audioSource);
    // the loudness of the whole mix is measured first (one gain for all of it, like a mastering engineer would)
    await audio.prepare((f) => { if (cancelled()) throw new Error("cancelled"); onProgress?.({ done: 0, total: A.map.total, measuring: f }); });
    await output.start();

    // ---- what each frame of the result shows
    const total = A.map.total;
    const nFrames = withVideo ? Math.max(1, Math.round(total * fps)) : 0;
    const frames = new Array(nFrames);
    const times = new Map(cams.map((c) => [c.id, []]));
    for (let n = 0; n < nFrames; n++) {
      const raw = A.map.outToRaw((n + 0.5) / fps);
      let show = A.camsAt(raw).filter((id) => times.has(id));
      if (!show.length) show = [cams[0].id];
      for (const id of show) { const c = cams.find((x) => x.id === id); times.get(id).push(Math.max(c.first || 0, raw - c.offset)); }
      frames[n] = { raw, show };
    }
    const iters = new Map(cams.map((c) => [c.id, c.sink.canvasesAtTimestamps(times.get(c.id))]));
    const lastPic = new Map(), used = new Map();
    const capOn = !!opts.captions && A.captions.groups.length > 0;
    const capStyle = A.captions.style;

    // ---- sound and pictures, interleaved in 2 s steps (keeps memory flat)
    const chunks = audio.chunks();
    let audioDone = false, audioFrames = 0;
    const pushAudio = async (untilSec) => {
      while (!audioDone && audioFrames / audio.sr < untilSec) {
        const r = await chunks.next();
        if (r.done) { audioDone = true; break; }
        const mono = r.value, n = mono.length;
        const planar = new Float32Array(n * 2);
        planar.set(mono, 0); planar.set(mono, n);
        const sample = new AudioSample({ data: planar, format: "f32-planar", numberOfChannels: 2, sampleRate: audio.sr, timestamp: audioFrames / audio.sr });
        await audioSource.add(sample);
        sample.close();
        audioFrames += n;
        if (!withVideo) onProgress?.({ done: Math.min(total, audioFrames / audio.sr), total });
      }
    };
    try {
      const STEP = 2;
      let n = 0, lastPrev = 0;
      for (let t = 0; t < total + STEP; t += STEP) {
        if (cancelled()) throw new Error("cancelled");
        await pushAudio(t + STEP);
        if (!withVideo) continue;
        const end = Math.min(nFrames, Math.round((t + STEP) * fps));
        for (; n < end; n++) {
          if (cancelled()) throw new Error("cancelled");
          const f = frames[n];
          const pics = [];
          for (const id of f.show) {
            const r = await iters.get(id).next();
            if (r.value?.canvas) lastPic.set(id, r.value.canvas);
            pics.push(r.value?.canvas || lastPic.get(id) || null);
            // a take whose last picture is in: its decoder is let go now, not at the end (many takes, many decoders)
            used.set(id, (used.get(id) || 0) + 1);
            if (used.get(id) === times.get(id).length) await iters.get(id).return?.();
          }
          ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
          if (pics.length === 1) { if (pics[0]) ctx.drawImage(pics[0], 0, 0, W, H); }
          else {
            // side by side: the middle of each camera's picture, cut to its tile
            const T = tiles(pics.length, W, H);
            pics.forEach((p, k) => { if (p) drawCover(ctx, p, W, H, T[k]); });
          }
          if (capOn) { const g = captionAt(A.captions.groups, f.raw); if (g) drawCaption(ctx, g, f.raw, capStyle, W, H); }
          await videoSource.add(n / fps, 1 / fps);
          const now = performance.now();
          if (now - lastPrev > 300) { lastPrev = now; onProgress?.({ done: n / fps, total, preview: canvas }); }
        }
      }
      await pushAudio(Infinity);
      for (const it of iters.values()) await it.return?.();
      onProgress?.({ done: total, total, finishing: true });
      await output.finalize();
    } catch (e) {
      for (const it of iters.values()) { try { await it.return?.(); } catch { /* closing */ } }
      throw e;
    }
    const mime = format.mimeType || (ext === "webm" ? "video/webm" : ext === "m4a" ? "audio/mp4" : "video/mp4");
    const blob = writable ? null : new Blob([target.buffer], { type: mime });
    return { blob, mime, ext, seconds: (performance.now() - t0) / 1000, frames: nFrames, vcodec, acodec, sound: audio.report() };
  } catch (e) {
    try { await output.cancel(); } catch { /* not started or already closed */ }
    throw e;
  } finally {
    closeAll();
  }
}
