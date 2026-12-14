// The first screen: drop the files (any number of videos, audio files and a transcript, or whole folders), check
// whose they are, name the project, start. Also lists earlier projects saved in this browser.
import { h, fmtBytes, fmtTime, fmtDur } from "./util.js";
import { classify, videoMeta, parsePcmHeader, SUB_EXT } from "./media.js";
import { isJunk, planTracks, episodesOf, personFolders } from "./intake.js";
import { parseSubtitles } from "./srt.js";
import { store } from "./store.js";
import { parseLog } from "./export.js";
import { APP_NAME, APP_VERSION } from "./version.js";
import { icon } from "./icons.js";
import { dialog } from "./ui.js";

/** sessionStorage, quietly doing nothing where the browser won't allow it */
function session(k, v) {
  try { if (v === undefined) return sessionStorage.getItem(k); sessionStorage.setItem(k, v); } catch { /* not allowed */ }
  return null;
}

const KIND_LABEL = { video: "Video", audio: "Audio", subs: "Transcript", log: "Project file" };
const COLORS = ["#3dd9c1", "#a48bff", "#ff9f43", "#5ffd44", "#ff6b9a", "#4da3ff", "#ffd23c", "#c58bff"];
const KIND_ICON = { video: "film", audio: "mic", subs: "doc", log: "list" };

const MAX_FILES = 400;
const folderOf = (path) => { const s = String(path || ""); const i = s.lastIndexOf("/"); return i > 0 ? s.slice(0, i) : ""; };
const lastName = (dir) => dir.split("/").filter(Boolean).pop() || "";
/** the folder all these paths are in ("" when they aren't in one) */
function commonDir(paths) {
  const parts = paths.map((p) => folderOf(p).split("/").filter(Boolean));
  if (!parts.length) return "";
  let n = Math.min(...parts.map((x) => x.length));
  for (let k = 0; k < n; k++) if (parts.some((x) => x[k] !== parts[0][k])) { n = k; break; }
  return parts[0].slice(0, n).join("/");
}

/** every file in a dropped folder, and in the folders inside it (a few levels deep), with its path */
async function filesFromEntry(entry, out, depth = 0) {
  if (out.length >= MAX_FILES) return;
  if (isJunk(entry.name, entry.fullPath)) { out.junk = (out.junk || 0) + 1; return; }
  if (entry.isFile) { out.push({ file: await new Promise((res, rej) => entry.file(res, rej)), path: entry.fullPath }); return; }
  if (!entry.isDirectory || depth > 3) return;
  const rd = entry.createReader();
  for (;;) {
    const batch = await new Promise((res, rej) => rd.readEntries(res, rej));
    if (!batch.length) break;
    for (const e of batch) await filesFromEntry(e, out, depth + 1);
  }
}

/** of several transcripts, the one to use: timed word by word, then subtitles, then text; the first of equals */
function bestSubs(list) {
  let best = null;
  for (const x of list) if (!best || (x.rank || 2) > (best.rank || 2)) best = x;
  return best;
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
    this.input = h("input", { type: "file", multiple: true, style: { display: "none" }, onchange: () => { this.add([...this.input.files].map((f) => ({ file: f, path: f.webkitRelativePath || f.name }))); this.input.value = ""; } });
    this.zone = h("div.drop-zone", { tabindex: 0, role: "button", "aria-label": "Choose your recording files", onclick: () => this.pick(), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.pick(); } } },
      h("div.dz-ic", icon("upload", 26)),
      h("div.dz-big", "Drop your recording here"),
      h("div.dz-sub", "or click to choose files · a whole folder works too"),
      h("div.dz-kinds",
        h("span", icon("film", 15), "the videos (one per camera)"), h("span", icon("mic", 15), "the audio files (one per mic)"), h("span", icon("doc", 15), "a transcript (optional: .srt, .vtt, .txt, .json…)")),
      h("div.dz-note", "Any mix works: a single video, a whole folder, recordings that were stopped and started again. Nothing is uploaded: your files stay on this computer."));
    for (const ev of ["dragenter", "dragover"]) this.zone.addEventListener(ev, (e) => { e.preventDefault(); this.zone.classList.add("over"); });
    this.zone.addEventListener("dragleave", () => this.zone.classList.remove("over"));
    this.zone.addEventListener("drop", (e) => this.onDrop(e));
    this.summary = h("div.file-sum");
    this.list = h("div.file-list");
    this.warn = h("div.warns");
    this.pname = h("input.input", { type: "text", placeholder: "Project name", maxlength: 80, oninput: () => { this.pnameTyped = !!this.pname.value; } });
    this.go = h("button.primary.big", { disabled: true, onclick: () => this.start() }, "Start editing");
    this.recent = h("div.recent");
    this.notices = h("div.notices");
    this.root.append(
      h("div.start",
        h("div.start-head",
          h("div.logo", icon("logo", 26, "logo-ic"), h("span.logo-name", "Podcast Studio"), h("span.logo-tags", h("span.lite", "Lite"), h("span.ver", `v${APP_VERSION}`))),
          h("p.tag", "Edit a podcast by its words. Cut what you don't want from the transcript, fine-tune every cut by ear, balance the voices and export the finished video. All in your browser.")),
        this.notices,
        this.zone, this.input,
        this.summary, this.list, this.warn,
        h("div.start-form",
          h("label", h("span", "Project name"), this.pname)),
        h("div.start-go", this.go),
        this.recent,
        h("div.start-foot.dim",
          h("p", "Works best in Chrome or Edge on a computer. Your work is saved in this browser as you go; when you're done, export the video (top right)."),
          h("p", `${APP_NAME} ${APP_VERSION}`))));
    document.addEventListener("dragover", (e) => e.preventDefault());
    document.addEventListener("drop", (e) => { if (!this.root.classList.contains("hidden") && !this.zone.contains(e.target)) { e.preventDefault(); this.onDrop(e); } });
    this.touch = !!globalThis.matchMedia?.("(hover: none) and (pointer: coarse)").matches && !session("psl.touchOk");
    this.renderNotices();
  }

  /**
   * Said up front, before anyone spends an evening editing: on a phone or tablet, that this is made for a computer;
   * in a browser that can't make video files, that the export needs another one; in a window that can't keep the
   * work (private browsing), that it won't be kept.
   */
  renderNotices() {
    const card = (cls, ic, title, text, btns = []) => h("div.notice" + cls, h("div.notice-ic", icon(ic, 18)),
      h("div.notice-txt", h("b", title), h("p", text), btns.filter(Boolean).length ? h("div.notice-btns", btns.filter(Boolean)) : null));
    const cards = [];
    this.root.classList.toggle("on-touch", this.touch);
    if (this.touch) {
      const copy = h("button", { onclick: async () => {
        try { await navigator.clipboard.writeText(location.href); copy.replaceChildren(icon("check", 15), " Link copied"); }
        catch {
          // no clipboard here: show the link, selected, for the phone's own Copy
          const field = h("input.notice-link", { value: location.href, readOnly: true, "aria-label": "Link to this page", onfocus: (e) => e.target.select() });
          copy.replaceWith(field);
          field.focus();
          field.select();
        }
      } }, icon("link", 15), " Copy the link");
      cards.push(card(".phone", "monitor", "Made for a computer",
        "Editing needs a keyboard, a mouse and a big screen, and the finished video is made by the browser on your computer. Open this page on a computer, in Chrome or Edge.",
        [navigator.share ? h("button.primary", { onclick: () => navigator.share({ title: APP_NAME, url: location.href }).catch(() => {}) }, icon("share", 15), " Send the link to my computer") : null,
          copy,
          h("button.link", { onclick: () => { session("psl.touchOk", "1"); this.touch = false; this.renderNotices(); } }, "Continue anyway")]));
    }
    if (!["VideoEncoder", "VideoDecoder", "AudioEncoder"].every((k) => k in globalThis)) {
      cards.push(card(".warn-card", "alert", "This browser can't make the finished video",
        "You can edit here, but exporting the video needs a browser that can make video files: Chrome or Edge on a computer works best."));
    }
    if (this.storageOff) {
      cards.push(card(".warn-card", "alert", "This window can't keep your work",
        "The browser isn't letting this page save anything (a private window does that). You can still edit, but your edit is lost when the tab closes: download the project file before you close it (Export → Captions & text)."));
    }
    this.notices.replaceChildren(...cards);
  }

  async pick() {
    if (window.showOpenFilePicker) {
      try {
        const hs = await window.showOpenFilePicker({ multiple: true });
        await this.add(await Promise.all(hs.map(async (hd) => { const file = await hd.getFile(); return { file, path: file.name, handle: hd }; })));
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
    const out = [], notes = [];
    let junk = 0;
    for (let k = 0; k < items.length; k++) {
      const en = entries[k];
      if (en?.isDirectory) {
        const fs = [];
        await filesFromEntry(en, fs);
        junk += fs.junk || 0;
        let dirHandles = null;
        if (handles[k]?.kind === "directory") {
          dirHandles = new Map();
          try { for await (const [name, hd] of handles[k].entries()) if (hd.kind === "file") dirHandles.set(name, hd); } catch { /* ignore */ }
        }
        for (const x of fs) out.push({ file: x.file, path: x.path, handle: folderOf(x.path) === en.fullPath ? dirHandles?.get(x.file.name) || null : null });
        if (fs.length >= MAX_FILES) notes.push(`That folder holds more than ${MAX_FILES} files: only the first ${MAX_FILES} were looked at.`);
      } else {
        const f = items[k].getAsFile() || plain[k];
        if (f) out.push({ file: f, path: en?.fullPath || f.name, handle: handles[k]?.kind === "file" ? handles[k] : null });
      }
    }
    if (!items.length) for (const f of plain) out.push({ file: f, path: f.name });
    await this.add(out, { junk, notes });
  }

  async add(list, { junk = 0, notes = [] } = {}) {
    const skipped = [], added = [];
    this.notes = [...notes];                     // what's said about the files is about the latest ones added
    for (const it of list) {
      if (isJunk(it.file.name, it.path)) { junk++; continue; }
      const kind = classify(it.file);
      if (!kind) { skipped.push(it.file.name); continue; }
      if (this.items.some((x) => x.file.name === it.file.name && x.file.size === it.file.size)) continue;
      const item = { ...it, path: it.path || it.file.name, kind, person: "", info: "…", probing: true };
      this.items.push(item);
      added.push(item);
      this.probe(item);
    }
    if (junk) this.notes.push(`Left out ${junk} hidden system file${junk > 1 ? "s" : ""} (the kind computers keep next to files on external drives).`);
    if (skipped.length) this.notes.push(`Left out ${skipped.length > 3 ? `${skipped.length} files` : skipped.join(", ")}: not a recording, a transcript or a project file.`);
    this.render();
    // a folder of episodes: edit one of them (asked once for each set of folders)
    const eps = episodesOf(this.items.map((x) => ({ path: x.path, kind: x.kind, x })));
    const key = eps?.map((g) => g.dir).join("\n");
    if (eps && added.length && key !== this.epsAsked) { this.epsAsked = key; await this.pickEpisode(eps, added); }
  }

  /** several episode folders were dropped at once: which one is this project? (Cancel takes back the files just added) */
  async pickEpisode(eps, added) {
    let pick = null;
    const rows = eps.map((g, k) => {
      const n = (kind) => g.items.filter((y) => y.kind === kind).length;
      const what = [n("video") && `${n("video")} video${n("video") > 1 ? "s" : ""}`, n("audio") && `${n("audio")} audio`, n("subs") && "transcript"].filter(Boolean).join(" · ");
      return h("button.ep-row", { onclick: () => pick?.(k) }, h("b", lastName(g.dir) || "(the folder itself)"), h("span.dim", what));
    });
    const r = await dialog({
      title: `That's ${eps.length} episodes`,
      body: [h("p", "Each of these folders holds an episode of its own. Which one do you want to edit?"), h("div.ep-list", rows)],
      buttons: [{ label: "Cancel", value: null }, { label: "Use all the files together", value: "all" }],
      wide: true, setup: ({ close }) => { pick = close; },
    });
    if (r === "all") return;
    if (r === null) { const gone = new Set(added); this.items = this.items.filter((x) => !gone.has(x)); this.epsAsked = null; }
    else {
      const inEp = new Set(eps.flatMap((g) => g.items.map((y) => y.x)));
      const keep = new Set(eps[r].items.map((y) => y.x));
      this.items = this.items.filter((x) => !inEp.has(x) || keep.has(x));
    }
    this.render();
  }

  /** whose each file is, which belong together, which are takes: the same rules the editor opens them with */
  plan() {
    const media = this.items.filter((x) => !x.bad && (x.kind === "video" || x.kind === "audio"));
    for (const x of media) { delete x.take; delete x.mate; delete x.left; }
    // files in a folder per person: a camera file there is that person's
    const byFolder = personFolders(media);
    const subs = bestSubs(this.items.filter((x) => x.kind === "subs" && !x.bad));
    const p = planTracks(media.map((x, k) => ({ id: k, kind: x.kind, name: x.file.name, person: x.edited ? x.person : byFolder?.get(x) || "", duration: x.duration })), { session: subs?.duration || 0 });
    p.people.forEach((pp, i) => { for (const k of pp.ids) { media[k].pi = i; if (!media[k].edited) media[k].person = pp.name; } });
    for (const m of p.mics) if (m.takes) m.parts.forEach((id, n) => { media[id].take = `take ${n + 1} of ${m.parts.length}`; });
    for (const [v, a] of Object.entries(p.pairs)) { media[v].mate = media[a]; media[a].mate = media[v]; media[v].take ||= media[a].take; }
    for (const l of p.left) media[l.id].left = l.why;
    return { p, media };
  }

  async probe(item) {
    const f = item.file;
    try {
      if (item.kind === "video") {
        const m = await videoMeta(f);
        URL.revokeObjectURL(m.url);
        item.duration = m.duration;
        item.info = m.error ? "can't be played in this browser" : `${m.width}×${m.height} · ${fmtTime(m.duration, { dec: 0 })}`;
        if (m.error) {
          // the picture can't be shown here, but the sound may still be readable: then it's used as audio
          const a = new Audio(); a.preload = "metadata";
          const url = URL.createObjectURL(f);
          await new Promise((res) => { a.onloadedmetadata = res; a.onerror = res; a.src = url; setTimeout(res, 8000); });
          URL.revokeObjectURL(url);
          if (Number.isFinite(a.duration) && a.duration > 0) {
            item.kind = "audio";
            item.duration = a.duration;
            item.info = `the picture can't be shown in this browser: only its sound is used · ${fmtTime(a.duration, { dec: 0 })}`;
          } else { item.bad = true; item.info = "can't be played in this browser (try Chrome or Edge, or a copy saved as .mp4)"; }
        }
      } else if (item.kind === "audio") {
        const w = /\.(wav|wave|bwf|aif|aiff|aifc|caf)$/i.test(f.name) ? await parsePcmHeader(f) : null;
        if (w && !w.unsupported) { item.duration = w.frames / w.sr; item.info = `${(w.sr / 1000).toFixed(1)} kHz · ${w.ch === 1 ? "mono" : w.ch + " ch"} · ${fmtTime(item.duration, { dec: 0 })}`; }
        else {
          const a = new Audio(); a.preload = "metadata";
          const url = URL.createObjectURL(f);
          await new Promise((res) => { a.onloadedmetadata = res; a.onerror = res; a.src = url; setTimeout(res, 8000); });
          item.duration = a.duration; URL.revokeObjectURL(url);
          item.info = Number.isFinite(a.duration) ? fmtTime(a.duration, { dec: 0 }) : "audio";
        }
      } else if (item.kind === "subs" || item.kind === "log") {
        const text = await f.text();
        const d = item.kind === "log" ? parseLog(text) : null;
        if (d) {
          item.log = d;
          item.info = `project file of “${d.project?.name}” · ${d.edit?.cuts?.length || 0} cuts · continues that edit`;
          if (!this.pname.value) this.pname.value = d.project?.name || "";
        } else {
          // subtitles, or a transcript saved as text or JSON by a transcription tool
          const cues = parseSubtitles(text);
          if (item.kind === "log" && !cues.length) { item.info = `not a ${APP_NAME} project file or a transcript, ignored`; item.bad = true; }
          else {
            item.kind = "subs";
            item.cues = cues.length;
            const words = cues.some((c) => c.ws);
            // the best of several: word by word, then subtitles, then text with a time now and then
            item.rank = words ? 3 : SUB_EXT.includes((f.name.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1]) || /\.json$/i.test(f.name) ? 2 : 1;
            item.duration = cues.length ? cues[cues.length - 1].b : 0;
            item.info = cues.length ? `${cues.length} lines${words ? " · timed word by word" : ""} · until ${fmtTime(item.duration, { dec: 0 })}` : "no lines found in it";
            item.bad = !cues.length;
          }
        }
      }
    } catch (e) {
      item.info = "couldn't read it: " + (e.message || e);
      item.bad = true;
    }
    item.probing = false;
    this.render();
  }

  render() {
    const { p, media } = this.plan();
    const it = this.items;
    // the files in the order of the people they belong to (each person's takes together)
    const sorted = [...it].sort((x, y) => (x.pi ?? 1e3) - (y.pi ?? 1e3) || String(x.take || "").localeCompare(String(y.take || ""), undefined, { numeric: true }) || (x.kind === "video" ? 0 : 1) - (y.kind === "video" ? 0 : 1));
    this.list.replaceChildren(...sorted.map((x) => {
      const person = (x.kind === "video" || x.kind === "audio") && !x.bad
        ? h("input.person", { value: x.person, title: "Whose camera / mic is this?", "aria-label": `Whose is ${x.file.name}?`, oninput: (e) => { x.person = e.target.value; x.edited = !!x.person.trim(); this.renderWarn(); }, onchange: () => this.render() })
        : h("span.dim", x.kind === "subs" ? "everyone" : "");
      const extra = [x.take, x.mate ? `with its ${x.mate.kind === "video" ? "video" : "audio"}` : "", x.left ? "left out: sounds like everyone mixed together" : ""].filter(Boolean);
      return h("div.file-row" + (x.bad || x.left ? ".bad" : ""),
        h("span.fi", icon(KIND_ICON[x.kind] || "doc", 18)),
        h("div.fn", h("div.fname", { title: x.path || x.file.name }, x.file.name), h("div.finfo.dim", [KIND_LABEL[x.kind], fmtBytes(x.file.size), x.info, ...extra].join(" · "))),
        person,
        h("button.icon.ghost", { title: "Remove", "aria-label": `Remove ${x.file.name}`, onclick: () => { this.items.splice(this.items.indexOf(x), 1); this.render(); } }, icon("x", 15)));
    }));
    // who's who, in one line
    const people = p.people.map((pp, i) => {
      const mine = media.filter((x) => x.pi === i);
      const takes = p.mics.find((m) => m.pi === i && m.takes)?.parts.length;
      const v = mine.filter((x) => x.kind === "video").length, a = mine.filter((x) => x.kind === "audio").length;
      const what = takes ? `${takes} takes` : [v && (v > 1 ? `${v} cameras` : "camera"), a && (a > 1 ? `${a} mics` : "mic")].filter(Boolean).join(" + ") || (v ? "camera" : "mic");
      // the name renames the person: every file of theirs (the field on a file moves just that file to someone)
      const name = h("input.fs-name", {
        value: pp.name, size: Math.max(3, pp.name.length), title: "Rename (all of this person's files)", "aria-label": `Rename ${pp.name}`,
        oninput: (e) => { e.target.size = Math.max(3, e.target.value.length); },
        onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); else if (e.key === "Escape") { e.target.value = pp.name; e.target.blur(); } },
        onchange: (e) => {
          const v = e.target.value.trim();
          if (!v) { e.target.value = pp.name; return; }
          for (const x of media) if (x.pi === i) { x.person = v; x.edited = true; }
          this.render();
        },
      });
      return h("span.fs-p", h("span.dot", { style: { background: COLORS[i % COLORS.length] } }), name, ` ${what}`);
    });
    this.summary.replaceChildren(...(people.length ? [h("span.dim", `${people.length} ${people.length === 1 ? "person" : "people"}:`), ...people] : []));
    if (!this.pnameTyped && !it.some((x) => x.kind === "log" && x.log)) {
      // the folder the recordings came from names the project, else the transcript or the first file
      const dir = lastName(commonDir(media.map((x) => x.path)));
      const s = it.find((x) => x.kind === "subs") || it.find((x) => x.kind === "video") || it.find((x) => x.kind === "audio");
      const name = dir || (s ? s.file.name.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim() : "");
      this.pname.value = name.slice(0, 80);
    }
    this.renderWarn(p);
  }

  renderWarn(plan) {
    const it = this.items.filter((x) => !x.bad);
    const vids = it.filter((x) => x.kind === "video"), auds = it.filter((x) => x.kind === "audio"), subs = it.filter((x) => x.kind === "subs"), logs = it.filter((x) => x.kind === "log");
    const w = [...(this.notes || [])];
    if (subs.length > 1) w.push(`${subs.length} transcripts: “${bestSubs(subs).file.name}” is used.`);
    if (!auds.length && vids.length) w.push("No separate audio files: the sound comes from the video files. Works, just takes a little longer to load.");
    if (!subs.length && (vids.length || auds.length)) w.push("No transcript file: the app can transcribe the recording for you (Transcript → Automatic), or you can edit on the timeline only.");
    const P = plan || this.plan().p;
    const solo = P.people.length < 2 && !subs.length;
    for (const n of P.notes) if (n.kind === "takes") w.push(`${P.people[n.pi].name}'s recording stopped and started again (${n.n} takes). They go in one lane, ${solo ? "one after another, in file-name order." : "each where it happened in the conversation: that's worked out from the sound when the project opens."}`);
    const durs = [...vids, ...auds].map((x) => x.duration).filter((d) => Number.isFinite(d) && d > 0);
    if (!P.notes.length && durs.length > 1 && Math.max(...durs) - Math.min(...durs) > 1.5) w.push(`The files have different lengths (${durs.map((d) => fmtTime(d, { dec: 0 })).join(", ")}), so they were probably started at different moments. The cameras are lined up with the sound when the project opens; you can also move any file by hand (right-click its lane).`);
    if (P.people.length > 8) w.push(`${P.people.length} different people: check that each camera and mic says whose it is (files with the same name go in one lane).`);
    const probing = this.items.some((x) => x.probing && (x.kind === "video" || x.kind === "audio"));
    const ok = vids.length + auds.length > 0;
    this.go.disabled = !ok || probing;
    this.go.textContent = probing ? "Reading the files…" : logs.length ? "Continue that edit" : "Start editing";
    this.warn.replaceChildren(...w.map((s) => h("div.warn", s)));
  }

  start() {
    const it = this.items.filter((x) => !x.bad);
    // the transcript that's used goes first (the editor takes the first)
    const sub = bestSubs(it.filter((x) => x.kind === "subs"));
    this.onStart({
      items: sub ? [sub, ...it.filter((x) => x !== sub)] : it,
      name: this.pname.value.trim() || "Untitled project",
      log: it.find((x) => x.kind === "log")?.log || null,
    });
  }

  async refreshRecent() {
    let list = [];
    try { list = await store.listProjects(); if (this.storageOff) { this.storageOff = false; this.renderNotices(); } }
    catch (e) { console.warn("storage", e); if (!this.storageOff) { this.storageOff = true; this.renderNotices(); } }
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

