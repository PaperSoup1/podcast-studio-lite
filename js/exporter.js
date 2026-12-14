// The export window: choose what to make (the finished video, the sound, or captions and text), watch it being
// made, then save it. When it's done the project file is offered as well, for anyone who wants to keep the edit
// or was asked to send it.
import { h, fmtTime, fmtWait, downloadBlob, safeFileName } from "./util.js";
import { renderEdit, loadMediabunny, sizeChoices, estimateBytes, learnSizeRatio, QUALITIES } from "./render.js";
import { renderEditedWav, buildLogMarkdown, LOUDNESS, TRUE_PEAK } from "./export.js";
import { icon } from "./icons.js";
import { toast } from "./ui.js";

const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);
const fmtFps = (f) => (Math.abs(f - Math.round(f)) < 0.01 ? String(Math.round(f)) : f.toFixed(2));

/** where the result goes: a file the person picks (streamed straight to disk), the browser's private storage
 *  (then a normal download), or memory */
async function openTarget(name, ext, mime, what) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: what, accept: { [mime]: ["." + ext] } }] });
      return { kind: "file", handle, writable: await handle.createWritable(), name: handle.name };
    } catch (e) {
      if (e?.name === "AbortError") return null;
      console.warn("save dialog", e);
    }
  }
  try {
    const root = await navigator.storage.getDirectory();
    for await (const k of root.keys()) if (k.startsWith("export-")) await root.removeEntry(k).catch(() => {});
    const handle = await root.getFileHandle(`export-${Date.now()}.${ext}`, { create: true });
    return { kind: "temp", handle, writable: await handle.createWritable(), name, root };
  } catch (e) { console.warn("temporary storage", e); }
  return { kind: "memory", writable: null, name };
}

async function dropTarget(t) {
  try { await t?.writable?.abort?.(); } catch { /* closed already */ }
  try {
    if (t?.kind === "file") await t.handle.remove?.();
    if (t?.kind === "temp") await t.root.removeEntry(t.handle.name);
  } catch { /* nothing to remove */ }
}

/** the project file (.md) */
export function downloadProjectFile(A, ctl = "export") {
  A.log("export", { what: "project-file", ctl });
  const md = buildLogMarkdown(A);
  downloadBlob(new Blob([md], { type: "text/markdown" }), `${safeFileName(A.project.name)} (project file).md`);
  A.save();
  return md.length;
}

export function openExport(A, { tab } = {}) {
  if (document.querySelector(".modal-bg.export")) return;
  A.engine.pause();
  loadMediabunny().catch(() => {});                     // ready by the time Export is pressed
  const hasVideo = A.cams.length > 0;
  const base = safeFileName(A.project.name);
  const prefs = JSON.parse(localStorage.getItem("psl.export") || "{}");
  // the export can be as sharp as the sharpest camera
  const cam0 = [...A.cams].sort((a, b) => (b.height || 0) - (a.height || 0))[0];
  const v0 = cam0 && A.monitor?.activeVideo(cam0.id);
  const srcW = cam0?.width || v0?.videoWidth || 0, srcH = cam0?.height || v0?.videoHeight || 0;
  const sizes = sizeChoices(srcW, srcH);
  const fpsSrc = A.fps || 30;
  const hasWords = A.words().length > 0;
  const st = {
    tab: tab || (hasVideo ? "video" : "audio"),
    size: (sizes.find((s) => s.id === prefs.size) || sizes.find((s) => s.h === 1080) || sizes[0]).id,
    fps: prefs.fps && prefs.fps !== "source" ? +prefs.fps : "source",
    quality: QUALITIES.some((q) => q.id === prefs.quality) ? prefs.quality : "high",
    captions: !!A.captions.style.on && hasWords,
    aFormat: prefs.aFormat === "m4a" ? "m4a" : "wav",
    aWhich: "mix",
    // loudness: a video usually goes to a video site (-14 LUFS), the sound alone to podcast apps (-16 LUFS)
    loudV: LOUDNESS.some((x) => x.id === prefs.loudV) ? prefs.loudV : "-14",
    loudA: LOUDNESS.some((x) => x.id === prefs.loudA) ? prefs.loudA : "-16",
  };
  const savePrefs = () => localStorage.setItem("psl.export", JSON.stringify({ size: st.size, fps: st.fps, quality: st.quality, aFormat: st.aFormat, loudV: st.loudV, loudA: st.loudA }));
  const loudRow = (key, mono) => {
    const cur = LOUDNESS.find((x) => x.id === st[key]) || LOUDNESS[0];
    const hint = cur.target == null ? "Exported as you hear it; a limiter only keeps it from clipping."
      : `Made as loud as ${cur.hint} play it, with every peak under ${TRUE_PEAK} dB.${mono ? " A mono WAV comes out 3 dB lower: it sounds the same once it plays on both speakers." : ""}`;
    return row("Loudness", segs(LOUDNESS.map((x) => [x.id, x.label]), st[key], (v) => { st[key] = v; savePrefs(); }), hint);
  };

  const box = h("div.modal.export-box", { role: "dialog", "aria-label": "Export" });
  const bg = h("div.modal-bg.export", box);
  let busy = false;
  const close = () => { if (busy) return; bg.remove(); document.removeEventListener("keydown", onKey, true); };
  const onKey = (e) => { if (e.key === "Escape" && !busy) { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey, true);
  bg.addEventListener("pointerdown", (e) => { if (e.target === bg && !busy) close(); });
  document.body.append(bg);

  const head = (title, closable = true) => h("div.ex-head", h("h2", title), closable ? h("button.icon.ghost", { title: "Close", "aria-label": "Close", onclick: close }, icon("x")) : null);
  const row = (label, ctl, hint) => h("div.ex-row", h("div.ex-label", label, hint ? h("div.ex-hint", hint) : null), h("div.ex-ctl", ctl));
  const segs = (opts, cur, set) => h("div.segs", opts.map(([v, l]) => h("button.seg" + (v === cur ? ".on" : ""), { onclick: () => { set(v); settings(); } }, l)));
  const camSummary = () => {
    if ((A.camGroups?.length || 0) < 2) return null;
    const m = A.edit.camMode || "auto";
    const name = m === "auto" ? "switches to whoever is talking" : m === "both" ? (A.camGroups.length > 2 ? "all side by side" : "both side by side") : `${A.camGroups.find((g) => g.id === m)?.label || "one camera"} only`;
    const n = A.edit.cams.length;
    return `Camera: ${name}${n ? `, with ${n} part${n > 1 ? "s" : ""} chosen by hand` : ""}`;
  };

  // ------------------------------------------------------------ 1. settings
  function settings() {
    const tabBtn = (id, ic, label, disabled) => h("button.ex-tab" + (st.tab === id ? ".on" : ""), { disabled, onclick: () => { st.tab = id; settings(); } }, icon(ic, 16), h("span", label));
    const tabs = h("div.ex-tabs", tabBtn("video", "film", "Video", !hasVideo), tabBtn("audio", "wave", "Audio only"), tabBtn("text", "doc", "Captions & text"));
    const info = h("div.ex-info");
    let body, primary = null;
    if (st.tab === "video") {
      const size = sizes.find((s) => s.id === st.size) || sizes[0];
      const fps = st.fps === "source" ? fpsSrc : st.fps;
      const sizeSel = h("select", { onchange: () => { st.size = sizeSel.value; savePrefs(); settings(); } },
        sizes.map((s) => h("option", { value: s.id, selected: s.id === st.size }, `${s.label}  (${s.w} × ${s.h})${s.h === srcH ? " · original" : ""}`)));
      const fpsOpts = [["source", `${fmtFps(fpsSrc)} fps · original`], ...[24, 25, 30, ...(fpsSrc >= 50 ? [60] : [])].filter((f) => Math.abs(f - fpsSrc) > 0.05).map((f) => [f, `${f} fps`])];
      const fpsSel = h("select", { onchange: () => { st.fps = fpsSel.value === "source" ? "source" : +fpsSel.value; savePrefs(); settings(); } },
        fpsOpts.map(([v, l]) => h("option", { value: v, selected: String(v) === String(st.fps) }, l)));
      const capBox = h("input", { type: "checkbox", checked: st.captions, disabled: !hasWords, onchange: () => { st.captions = capBox.checked; } });
      body = h("div.ex-body",
        row("Resolution", sizeSel),
        row("Frame rate", fpsSel),
        row("Quality", segs(QUALITIES.map((q) => [q.id, q.label]), st.quality, (v) => { st.quality = v; savePrefs(); })),
        row("Captions", h("label.check", capBox, hasWords ? " Show captions in the video" : " No transcript, so no captions"), hasWords ? "Uses your caption style (Aa under the video)." : null),
        loudRow("loudV", false),
        info);
      const cs = camSummary();
      info.replaceChildren(...[h("span", `MP4 · ${fmtTime(A.map.total, { dec: 0 })} long`), h("span.ex-size", ""), cs ? h("span", cs) : null].filter(Boolean));
      estimateBytes({ width: size.w, height: size.h, quality: st.quality, seconds: A.map.total }).then((b) => { info.querySelector(".ex-size").textContent = `about ${fmtBytes(b)}`; });
      primary = h("button.primary", { onclick: () => run({ video: true, width: size.w, height: size.h, fps, quality: st.quality, captions: st.captions, loudness: st.loudV }) }, icon("upload", 15), " Export video");
    } else if (st.tab === "audio") {
      const whichSel = A.mics.length > 1 ? h("select", { onchange: () => { st.aWhich = whichSel.value; } },
        h("option", { value: "mix", selected: st.aWhich === "mix" }, "All voices, mixed"),
        A.mics.map((m) => h("option", { value: m.id, selected: st.aWhich === m.id }, `Only ${m.label}'s mic`))) : null;
      body = h("div.ex-body",
        row("Format", segs([["wav", "WAV"], ["m4a", "M4A"]], st.aFormat, (v) => { st.aFormat = v; savePrefs(); }), st.aFormat === "wav" ? "Uncompressed, best for further editing." : "Compressed, much smaller. Plays everywhere."),
        whichSel ? row("Tracks", whichSel) : null,
        loudRow("loudA", st.aFormat === "wav"),
        info);
      const bytes = st.aFormat === "wav" ? A.map.total * (A.mics[0]?.src?.sr || 48000) * 2 : A.map.total * 192e3 / 8;
      info.replaceChildren(h("span", `${st.aFormat.toUpperCase()} · ${fmtTime(A.map.total, { dec: 0 })} long`), h("span", `about ${fmtBytes(bytes)}`), h("span", "Volumes, mutes and crossfades included"));
      primary = h("button.primary", { onclick: () => run({ video: false, which: st.aWhich, format: st.aFormat, loudness: st.loudA }) }, icon("upload", 15), " Export audio");
    } else {
      const item = (ic, title, sub, fn) => h("div.ex-file", h("div.ex-file-ic", icon(ic, 18)), h("div.ex-file-txt", h("b", title), h("div.ex-hint", sub)), h("button", { onclick: fn }, icon("download", 15), " Download"));
      const save = (what, text, name) => { A.log("export", { what, bytes: text.length }); downloadBlob(new Blob([text], { type: "text/plain" }), `${base} - ${name}`); A.save(); };
      body = h("div.ex-body.files",
        item("doc", "Captions (.srt)", hasWords ? "Timed to the edited video. Most video apps and platforms accept this." : "Needs a transcript.", () => { if (hasWords) save("srt-edit", A.captions.srt("edit"), "captions.srt"); }),
        item("doc", "Captions on the original timing (.srt)", "For the unedited recording.", () => { if (hasWords) save("srt-orig", A.captions.srt("original"), "captions (original timing).srt"); }),
        item("doc", "Transcript (.txt)", "What's left after your cuts, by speaker.", () => { if (hasWords) save("text", A.editedText(), "transcript.txt"); }),
        item("doc", "Project file (.md)", "Your edit and its full history in one small file. Keep it to continue later, or send it to someone who asked for it.", () => downloadProjectFile(A, "export-window")));
    }
    box.replaceChildren(head("Export"), tabs, body,
      h("div.ex-foot", h("div.spacer"), h("button", { onclick: close }, st.tab === "text" ? "Close" : "Cancel"), primary));
  }

  // ------------------------------------------------------------ 2. making it
  async function run(o) {
    const isWav = !o.video && o.format === "wav";
    const ext = o.video ? "mp4" : isWav ? "wav" : "m4a";
    const label = o.which && o.which !== "mix" ? ` (${A.mics.find((m) => m.id === o.which)?.label})` : "";
    const name = `${base}${label}.${ext}`;
    const mime = o.video ? "video/mp4" : isWav ? "audio/wav" : "audio/mp4";
    let target = null;
    let fileName = name;
    if (o.video) {
      // a browser without the usual video encoder makes a WebM file instead
      try { const MB = await loadMediabunny(); if ((await MB.getFirstEncodableVideoCodec(["avc", "vp9", "av1"], { width: o.width, height: o.height })) !== "avc") fileName = name.replace(/\.mp4$/, ".webm"); } catch { /* checked again while rendering */ }
    }
    // every export is written as it's made: to the file the person picks, else to the browser's own storage first
    // (then downloaded), so a long one never has to fit in memory
    target = await openTarget(fileName, fileName.split(".").pop(), fileName.endsWith(".webm") ? "video/webm" : mime, o.video ? "Video" : "Audio");
    if (!target) return;                                  // the save dialog was closed
    busy = true;
    A.exporting = true;
    let cancel = false, lock = null;
    try { lock = await navigator.wakeLock?.request("screen"); } catch { /* not allowed */ }
    const pw = 427, ph = o.video ? Math.max(120, Math.min(760, Math.round((pw * o.height) / o.width))) : 240;
    const preview = h("canvas.ex-preview", { width: pw, height: ph });
    const bar = h("div.bar.big", h("div.fill"));
    const pct = h("span.ex-pct", "0%");
    const line = h("div.ex-line.dim", "Starting…");
    box.replaceChildren(head(o.video ? "Exporting video" : "Exporting audio", false),
      o.video ? h("div.ex-prev-wrap", preview) : h("div.ex-prev-wrap.audio", icon("wave", 42)),
      h("div.ex-progress", bar, pct), line,
      h("p.ex-hint", "Keep this tab open. You can use other apps in the meantime."),
      h("div.ex-foot", h("div.spacer"), h("button", { onclick: () => { cancel = true; line.textContent = "Stopping…"; } }, "Cancel")));
    const pctx = preview.getContext("2d");
    const t0 = performance.now();
    const total = A.map.total;
    const progress = (p) => {
      const f = Math.min(1, p.done / Math.max(0.001, total));
      bar.firstChild.style.width = `${(f * 100).toFixed(1)}%`;
      pct.textContent = `${Math.floor(f * 100)}%`;
      const el = (performance.now() - t0) / 1000;
      const eta = f > 0.02 && el > 3 ? (el / f) * (1 - f) : null;
      line.textContent = p.measuring != null ? `Measuring the loudness… ${Math.floor(p.measuring * 100)}%`
        : p.finishing ? "Finishing the file…" : `${fmtTime(p.done, { dec: 0 })} of ${fmtTime(total, { dec: 0 })}${eta != null ? ` · about ${fmtWait(eta)} left` : ""}`;
      if (p.preview) pctx.drawImage(p.preview, 0, 0, preview.width, preview.height);
    };
    A.log("export-start", { what: o.video ? "video" : "audio", ...o, kind: target?.kind || "download" });
    try {
      let res;
      if (isWav) {
        const out = await renderEditedWav(A, { which: o.which || "mix", writable: target.writable, loudness: o.loudness, onMeasure: (f) => progress({ done: 0, measuring: f }), onProgress: (f) => progress({ done: f * total }), isCancelled: () => cancel });
        res = { blob: out.blob || null, ext: "wav", mime, seconds: (performance.now() - t0) / 1000, sound: out.sound };
      } else {
        res = await renderEdit(A, { ...o, writable: target.writable, onProgress: progress, isCancelled: () => cancel });
      }
      let bytes = res.blob?.size || 0, file = res.blob || null;
      if (target?.kind === "file") bytes = (await target.handle.getFile()).size;
      if (target?.kind === "temp") { file = await target.handle.getFile(); bytes = file.size; }
      const outName = target?.kind === "file" ? target.name : name.replace(/\.mp4$/, "." + res.ext);
      if (target?.kind !== "file") downloadBlob(file, outName);
      A.log("export", { what: o.video ? "video" : "audio", ...o, bytes, secs: Math.round(res.seconds), kind: target?.kind || "download", vcodec: res.vcodec, acodec: res.acodec });
      if (o.video && res.vcodec === "avc") {
        const est = await estimateBytes({ width: o.width, height: o.height, quality: o.quality, seconds: total, raw: true });
        learnSizeRatio(bytes, est, (await estimateBytes({ quality: o.quality, seconds: total, video: false })));
      }
      if (res.sound) A.log("export-sound", res.sound);
      A.save();
      done({ name: outName, bytes, seconds: res.seconds, saved: target?.kind === "file", file: target?.kind === "file" ? null : file, video: !!o.video, sound: res.sound });
    } catch (e) {
      await dropTarget(target);
      busy = false;
      if (String(e?.message) === "cancelled") {
        A.log("export-cancel", { what: o.video ? "video" : "audio" });
        toast("Export cancelled.");
        settings();
      } else {
        console.error(e);
        A.log("export-failed", { what: o.video ? "video" : "audio", error: String(e?.message || e).slice(0, 300) });
        failed(e);
      }
    } finally {
      busy = false;
      A.exporting = false;
      try { await lock?.release(); } catch { /* released */ }
    }
  }

  // ------------------------------------------------------------ 3. done
  function done(r) {
    const again = r.file ? h("button", { onclick: () => downloadBlob(r.file, r.name) }, icon("download", 15), " Download again") : null;
    const projBtn = h("button", { onclick: () => { downloadProjectFile(A, "export-done"); projBtn.replaceChildren(icon("check", 15), " Project file downloaded"); } }, icon("download", 15), " Download project file (.md)");
    box.replaceChildren(
      h("div.ex-done",
        h("div.ex-done-ic", icon("checkCircle", 44)),
        h("h2", "Export complete"),
        h("div.ex-done-name", r.name),
        h("div.dim", `${fmtTime(A.map.total, { dec: 0 })} · ${fmtBytes(r.bytes)} · made in ${fmtWait(r.seconds)}`),
        r.sound?.lufs != null ? h("div.dim", `Loudness ${String(r.sound.lufs).replace("-", "−")} LUFS · peaks ${String(r.sound.truePeak).replace("-", "−")} dB`) : null,
        h("p.dim", r.saved ? "Saved where you chose." : "Saved to your Downloads folder."),
        again),
      h("div.ex-proj",
        h("div.ex-file-ic", icon("doc", 18)),
        h("div.ex-file-txt", h("b", "Project file"), h("div.ex-hint", "Your edit and its full history in one small file. Keep it to continue later, or send it to someone who asked for it.")),
        projBtn),
      h("div.ex-foot", h("button.link", { onclick: () => settings() }, "Export something else"), h("div.spacer"), h("button.primary", { onclick: close }, "Done")));
  }

  function failed(e) {
    box.replaceChildren(head("Export didn't finish"),
      h("div.ex-body", h("p", String(e?.message || e)),
        h("p.dim", e?.network || e?.fileGone ? "Your edit is safe: nothing is lost." : "Your edit is safe. Try again, or try a smaller resolution. Chrome or Edge on a computer works best.")),
      h("div.ex-foot", h("div.spacer"), h("button", { onclick: close }, "Close"), h("button.primary", { onclick: () => settings() }, "Back")));
  }

  settings();
}
