// The first screen: drop the files (up to 2 videos, 2 audio files and a transcript - any mix), say whose they
// are, name the project, start. Also lists earlier projects saved in this browser.
import { h, fmtBytes, fmtTime, fmtDur } from "./util.js";
import { classify, personFromName, videoMeta, parseWavHeader } from "./media.js";
import { parseSubtitles } from "./srt.js";
import { store } from "./store.js";
import { parseLog } from "./export.js";
import { APP_NAME, APP_VERSION } from "./version.js";
import { icon } from "./icons.js";
import { dialog } from "./ui.js";

const KIND_LABEL = { video: "Video", audio: "Audio", subs: "Transcript", log: "Project file" };
const KIND_ICON = { video: "film", audio: "mic", subs: "doc", log: "list" };

/** read every file in a dropped folder (one level deep is plenty) */
async function filesFromEntry(entry, out, depth = 0) {
  if (entry.isFile) { out.push(await new Promise((res, rej) => entry.file(res, rej))); return; }
  if (!entry.isDirectory || depth > 1) return;
  const rd = entry.createReader();
  for (;;) {
    const batch = await new Promise((res, rej) => rd.readEntries(res, rej));
    if (!batch.length) break;
    for (const e of batch) if (!e.name.startsWith(".")) await filesFromEntry(e, out, depth + 1);
  }
}

export class StartScreen {
  constructor(root, { onStart, onOpenRecent }) {
    this.root = root;
    this.onStart = onStart;
    this.onOpenRecent = onOpenRecent;
    this.items = [];          // {file, kind, person, handle, info}
    this.build();
    this.refreshRecent();
  }

  build() {
    this.input = h("input", { type: "file", multiple: true, style: { display: "none" }, onchange: () => { this.add([...this.input.files].map((f) => ({ file: f }))); this.input.value = ""; } });
    this.zone = h("div.drop-zone", { tabindex: 0, role: "button", "aria-label": "Choose your recording files", onclick: () => this.pick(), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.pick(); } } },
      h("div.dz-ic", icon("upload", 26)),
      h("div.dz-big", "Drop your recording here"),
      h("div.dz-sub", "or click to choose files · a whole folder works too"),
      h("div.dz-kinds",
        h("span", icon("film", 15), "up to 2 videos"), h("span", icon("mic", 15), "up to 2 audio tracks (one per mic)"), h("span", icon("doc", 15), "a transcript (.srt or .vtt, optional)")),
      h("div.dz-note", "Any mix works, even a single video. Nothing is uploaded: your files stay on this computer."));
    for (const ev of ["dragenter", "dragover"]) this.zone.addEventListener(ev, (e) => { e.preventDefault(); this.zone.classList.add("over"); });
    this.zone.addEventListener("dragleave", () => this.zone.classList.remove("over"));
    this.zone.addEventListener("drop", (e) => this.onDrop(e));
    this.list = h("div.file-list");
    this.warn = h("div.warns");
    this.pname = h("input.input", { type: "text", placeholder: "Project name", maxlength: 80 });
    this.go = h("button.primary.big", { disabled: true, onclick: () => this.start() }, "Start editing");
    this.recent = h("div.recent");
    this.root.append(
      h("div.start",
        h("div.start-head",
          h("div.logo", icon("logo", 26, "logo-ic"), h("span", "Podcast Studio"), h("span.lite", "Lite"), h("span.ver", `v${APP_VERSION}`)),
          h("p.tag", "Edit a podcast by its words. Cut what you don't want from the transcript, fine-tune every cut by ear, balance the voices and export the finished video. All in your browser.")),
        this.zone, this.input,
        this.list, this.warn,
        h("div.start-form",
          h("label", h("span", "Project name"), this.pname)),
        h("div.start-go", this.go),
        this.recent,
        h("div.start-foot.dim",
          h("p", "Works best in Chrome or Edge on a computer. Your work is saved in this browser as you go; when you're done, export the video (top right)."),
          h("p", `${APP_NAME} ${APP_VERSION}`))));
    document.addEventListener("dragover", (e) => e.preventDefault());
    document.addEventListener("drop", (e) => { if (!this.root.classList.contains("hidden") && !this.zone.contains(e.target)) { e.preventDefault(); this.onDrop(e); } });
  }

  async pick() {
    if (window.showOpenFilePicker) {
      try {
        const hs = await window.showOpenFilePicker({ multiple: true });
        await this.add(await Promise.all(hs.map(async (hd) => ({ file: await hd.getFile(), handle: hd }))));
        return;
      } catch (e) { if (e.name === "AbortError") return; }
    }
    this.input.click();
  }

  async onDrop(e) {
    e.preventDefault();
    this.zone.classList.remove("over");
    const dt = e.dataTransfer;
    const items = [...(dt.items || [])].filter((it) => it.kind === "file");
    // handles must be asked for right away (before any await)
    const handleP = items.map((it) => (it.getAsFileSystemHandle ? it.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null)));
    const entries = items.map((it) => it.webkitGetAsEntry?.() || null);
    const plain = [...(dt.files || [])];
    const handles = await Promise.all(handleP);
    const out = [];
    for (let k = 0; k < items.length; k++) {
      const en = entries[k];
      if (en?.isDirectory) {
        const fs = [];
        await filesFromEntry(en, fs);
        let dirHandles = null;
        if (handles[k]?.kind === "directory") {
          dirHandles = new Map();
          try { for await (const [name, hd] of handles[k].entries()) if (hd.kind === "file") dirHandles.set(name, hd); } catch { /* ignore */ }
        }
        for (const f of fs) out.push({ file: f, handle: dirHandles?.get(f.name) || null });
      } else {
        const f = items[k].getAsFile() || plain[k];
        if (f) out.push({ file: f, handle: handles[k]?.kind === "file" ? handles[k] : null });
      }
    }
    if (!items.length) for (const f of plain) out.push({ file: f });
    await this.add(out);
  }

  async add(list) {
    for (const it of list) {
      const kind = classify(it.file);
      if (!kind) { this.note(`Skipped ${it.file.name} (not a video, audio, .srt or log file)`); continue; }
      if (this.items.some((x) => x.file.name === it.file.name && x.file.size === it.file.size)) continue;
      const item = { ...it, kind, person: kind === "video" || kind === "audio" ? personFromName(it.file.name) : "", info: "…" };
      this.items.push(item);
      this.probe(item);
    }
    this.pairNames();
    this.render();
  }

  note(msg) { this.notes = [...(this.notes || []), msg].slice(-4); this.render(); }

  /** "sam" vs "Sam" vs "sam rivera" -> one person; unnamed files get Person 1 / 2 */
  pairNames() {
    const media = this.items.filter((x) => x.kind === "video" || x.kind === "audio");
    const cap = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());
    for (const m of media) if (!m.edited) m.person = cap(String(m.person || "").trim());
    const names = [...new Set(media.map((m) => m.person).filter(Boolean))];
    if (!names.length || media.some((m) => !m.person)) {
      // no usable names: pair video k with audio k
      const vids = media.filter((m) => m.kind === "video"), auds = media.filter((m) => m.kind === "audio");
      vids.forEach((v, k) => { if (!v.person) v.person = `Person ${k + 1}`; });
      auds.forEach((a, k) => { if (!a.person) a.person = vids[k]?.person || `Person ${k + 1}`; });
    }
  }

  async probe(item) {
    const f = item.file;
    try {
      if (item.kind === "video") {
        const m = await videoMeta(f);
        URL.revokeObjectURL(m.url);
        item.duration = m.duration;
        item.info = m.error ? "can't be played in this browser" : `${m.width}×${m.height} · ${fmtTime(m.duration, { dec: 0 })}`;
        item.bad = !!m.error;
      } else if (item.kind === "audio") {
        const w = /\.wav$/i.test(f.name) ? await parseWavHeader(f) : null;
        if (w && !w.unsupported) { item.duration = w.frames / w.sr; item.info = `${(w.sr / 1000).toFixed(1)} kHz · ${w.ch === 1 ? "mono" : w.ch + " ch"} · ${fmtTime(item.duration, { dec: 0 })}`; }
        else {
          const a = new Audio(); a.preload = "metadata";
          const url = URL.createObjectURL(f);
          await new Promise((res) => { a.onloadedmetadata = res; a.onerror = res; a.src = url; setTimeout(res, 8000); });
          item.duration = a.duration; URL.revokeObjectURL(url);
          item.info = Number.isFinite(a.duration) ? fmtTime(a.duration, { dec: 0 }) : "audio";
        }
      } else if (item.kind === "subs") {
        const cues = parseSubtitles(await f.text());
        item.cues = cues.length;
        item.duration = cues.length ? cues[cues.length - 1].b : 0;
        item.info = cues.length ? `${cues.length} lines · until ${fmtTime(item.duration, { dec: 0 })}` : "no lines found in it";
        item.bad = !cues.length;
      } else if (item.kind === "log") {
        const d = parseLog(await f.text());
        item.log = d;
        item.info = d ? `project file of “${d.project?.name}” · ${d.edit?.cuts?.length || 0} cuts · continues that edit` : `not a ${APP_NAME} project file, ignored`;
        item.bad = !d;
        if (d && !this.pname.value) this.pname.value = d.project?.name || "";
      }
    } catch (e) {
      item.info = "couldn't read it: " + (e.message || e);
      item.bad = true;
    }
    this.render();
  }

  render() {
    const it = this.items;
    this.list.replaceChildren(...it.map((x, k) => {
      const person = (x.kind === "video" || x.kind === "audio")
        ? h("input.person", { value: x.person, title: "Whose camera / mic is this?", oninput: (e) => { x.person = e.target.value; x.edited = true; this.renderWarn(); } })
        : h("span.dim", x.kind === "subs" ? "both people" : "");
      return h("div.file-row" + (x.bad ? ".bad" : ""),
        h("span.fi", icon(KIND_ICON[x.kind] || "doc", 18)),
        h("div.fn", h("div.fname", x.file.name), h("div.finfo.dim", `${KIND_LABEL[x.kind]} · ${fmtBytes(x.file.size)} · ${x.info}`)),
        person,
        h("button.icon.ghost", { title: "Remove", "aria-label": `Remove ${x.file.name}`, onclick: () => { this.items.splice(k, 1); this.render(); } }, icon("x", 15)));
    }));
    if (!this.pname.value) {
      const s = it.find((x) => x.kind === "subs") || it.find((x) => x.kind === "video") || it.find((x) => x.kind === "audio");
      if (s) this.pname.value = s.file.name.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
    }
    this.renderWarn();
  }

  renderWarn() {
    const it = this.items.filter((x) => !x.bad);
    const vids = it.filter((x) => x.kind === "video"), auds = it.filter((x) => x.kind === "audio"), subs = it.filter((x) => x.kind === "subs"), logs = it.filter((x) => x.kind === "log");
    const w = [...(this.notes || [])];
    if (vids.length > 2) w.push(`${vids.length} videos - only the first 2 are used.`);
    if (auds.length > 2) w.push(`${auds.length} audio files - only the first 2 are used.`);
    if (subs.length > 1) w.push(`${subs.length} transcripts - only the first is used.`);
    if (!auds.length && vids.length) w.push("No separate audio files: the sound comes from the video files. Works, just takes a little longer to load.");
    if (!subs.length && (vids.length || auds.length)) w.push("No transcript file: the app can transcribe the recording for you (Transcript → Automatic), or you can edit on the timeline only.");
    const durs = [...vids, ...auds].map((x) => x.duration).filter((d) => Number.isFinite(d) && d > 0);
    if (durs.length > 1 && Math.max(...durs) - Math.min(...durs) > 1.5) w.push(`The files have different lengths (${durs.map((d) => fmtTime(d, { dec: 0 })).join(", ")}). If they don't line up, you can shift a mic later (right-click its lane).`);
    const people = new Set([...vids, ...auds].map((x) => x.person.trim().toLowerCase()));
    if (people.size > 2) w.push(`${people.size} different names - make sure each camera and mic says whose it is (two people max).`);
    const ok = vids.length + auds.length > 0;
    this.go.disabled = !ok;
    this.go.textContent = logs.length ? "Continue that edit" : "Start editing";
    this.warn.replaceChildren(...w.map((s) => h("div.warn", s)));
  }

  start() {
    const it = this.items.filter((x) => !x.bad);
    this.onStart({
      items: it,
      name: this.pname.value.trim() || "Untitled project",
      log: it.find((x) => x.kind === "log")?.log || null,
    });
  }

  async refreshRecent() {
    let list = [];
    try { list = await store.listProjects(); } catch { /* private mode etc. */ }
    if (!list.length) { this.recent.replaceChildren(); return; }
    this.recent.replaceChildren(h("h3", "Continue an earlier edit"), ...list.slice(0, 8).map((p) =>
      h("div.recent-row",
        h("div.rn", h("b", p.name), h("div.dim", `${p.cuts} cut${p.cuts === 1 ? "" : "s"} · ${fmtDur(p.duration || 0)} · last edited ${new Date(p.updated || 0).toLocaleString()}`),
          h("div.dim.small", (p.files || []).filter((f) => f.kind !== "log").map((f) => f.name).join(" · "))),
        h("button", { onclick: () => this.onOpenRecent(p) }, "Open"),
        h("button.icon.ghost", { title: "Remove from this list", "aria-label": `Remove ${p.name}`, onclick: async () => {
          const ok = await dialog({ title: `Remove “${p.name}”?`, body: [h("p", "The edit saved in this browser is deleted. Your recordings are not touched."), h("p.dim", "To keep the edit, open the project and download its project file first (Export → Captions & text).")], buttons: [{ label: "Cancel", value: false }, { label: "Remove", value: true, danger: true }] });
          if (ok) { await store.deleteProject(p.id); this.refreshRecent(); }
        } }, icon("x", 15)))));
  }

  show() { this.root.classList.remove("hidden"); this.refreshRecent(); }
  hide() { this.root.classList.add("hidden"); }
}

