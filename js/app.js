// Podcast Studio Lite - the editor. Wires the pieces together: files -> sources, the edit (with undo),
// playback, transcript, timeline, fine-tuning cuts, captions, saving, the edit history and the exports.
import { h, clamp, fmtTime, fmtDur, fmtWait, fmtShift, parseShift, debounce, throttle, hash, normWord, splitPunct, lowerBound, safeFileName, bumpUid } from "./util.js";
import { TimeMap, keepSegments } from "./timemap.js";
import {
  emptyEdit, addCut, restoreRange, removeCut, setCutEdge, cutAt, addMute, setMuteEdge, addFix, removeFix, fixIndex,
  setCam, toggleSplit, pieceAround, addNote, textCutRange, pauseCutRange, wordCutStates, wordsInRange, History,
} from "./edit.js";
import { parseSubtitles, cuesToWords, alignToReference, similarity } from "./srt.js";
import { speechThreshold, speechLevel, captionSpeakers, assignSpeakers, HOP } from "./timing.js";
import { findSuggestions, REASON_LABEL } from "./suggest.js";
import { voiceCurve } from "./voice.js";
import { openAudio, parseMp4, buildPeaks, buildEnv, videoMeta, Mp4AudioSource, PartsSource, composePeaks } from "./media.js";
import { findLag, sumEnvs } from "./sync.js";
import { planTracks } from "./intake.js";
import { placeTakes } from "./arrange.js";
import { renameOldTranscriptKey, uploadedOf } from "./compat.js";
import { Engine } from "./engine.js";
import { Monitor, Thumbnailer, autoCamPlan, camAt } from "./monitor.js";
import { Timeline } from "./timeline.js";
import { TranscriptView } from "./transcript.js";
import { RefinePanel } from "./refine.js";
import { Captions } from "./captions.js";
import { Recorder } from "./log.js";
import { APP_NAME, APP_VERSION, deviceId } from "./version.js";
import { KEY_ACTIONS, Keymap, comboOf, comboLabel, keysDialog } from "./keys.js";
import { icon } from "./icons.js";
import { openExport } from "./exporter.js";
import { store, fileSig } from "./store.js";
import { StartScreen } from "./start.js";
import { LocalTranscriber, AUTO, languageChoices, languageName, languageOf, modelsFor, defaultModel } from "./transcribe.js";
import { toast, menu, dialog, prompt, isTyping, closeMenu } from "./ui.js";

const $ = (s) => document.querySelector(s);
const COLORS = ["#3dd9c1", "#a48bff", "#ff9f43", "#5ffd44", "#ff6b9a", "#4da3ff", "#ffd23c", "#c58bff"];
const PEAKS_VERSION = "pk1";
const DEFAULT_SETTINGS = { padBefore: 0.15, padAfter: 0.15, pauseKeep: 0.35, pauseShow: 0.9, pauseMin: 1.0, xf: 10, longCut: 120 };
const SRC_NAME = { e: "est", f: "fit", r: "ref", i: "interp", l: "local", w: "word" };

function normalizeEdit(e) {
  const d = emptyEdit();
  for (const k of Object.keys(d)) if (e?.[k] !== undefined) d[k] = e[k];
  return d;
}
function unpackWords(arr) {
  return (arr || []).map((x, i) => ({ s: x[0] / 1000, e: x[1] / 1000, w: x[2], spk: x[3] ?? 0, src: SRC_NAME[x[4]] || x[4] || "est", i }));
}
/** how loud a mic's loud parts are: the 99.5th percentile of its 10 ms loudness (0 if silent) */
function speechPeak(env) {
  const loud = [];
  for (let f = 0; f < env.length; f += 7) if (env[f] > 1e-5) loud.push(env[f]);
  if (!loud.length) return 0;
  loud.sort((a, b) => a - b);
  return loud[Math.floor(loud.length * 0.995)] || loud[loud.length - 1];
}
const ordinal = (n) => ["", "1st", "2nd", "3rd"][n] || `${n}th`;
/** quiet mics are drawn bigger so they're as easy to see as loud ones (display only, not the sound) */
const displayGain = (peak) => (peak > 0 ? clamp(0.42 / Math.max(peak, 1e-4), 1, 48) : 1);
/** average speech loudness = TARGET for every mic (dB of the 10 ms RMS, about -20 dBFS of speech ≈ -16 LUFS) */
const TARGET_SPEECH_DB = -20;
/**
 * each mic's average loudness (dB) while its own person talks: frames where this mic, relative to its own speech
 * level, beats every other mic, and is above its speech threshold
 */
function speechLoudness(envs) {
  const refs = envs.map(speechLevel), thrs = envs.map(speechThreshold);
  const n = Math.min(...envs.map((e) => e.length));
  return envs.map((e, k) => {
    let sum = 0, cnt = 0;
    for (let f = 0; f < n; f++) {
      const x = e[f];
      if (x <= thrs[k]) continue;
      let mine = true;
      for (let j = 0; j < envs.length; j++) if (j !== k && envs[j][f] / refs[j] >= x / refs[k]) { mine = false; break; }
      if (mine) { sum += x * x; cnt++; }
    }
    return cnt > 50 ? 10 * Math.log10(sum / cnt) : NaN;
  });
}
/**
 * lanes of takes that were recorded together (the whole session stopped and started again): the same number of takes,
 * each take about as long as one of the other lane's (the numbers in their names needn't say which).
 * -> [{mics, maps}]: every mic in one set; maps[i][k] = the part of mics[i] that ran with part k of mics[0]
 */
function takeSets(mics) {
  const near = (a, b) => Math.abs(a - b) <= Math.max(2, 0.02 * Math.max(a, b));
  const match = (A, B) => {
    const used = new Set(), map = [];
    for (const p of A.parts) {
      let best = -1;
      B.parts.forEach((q, j) => {
        if (used.has(j) || !near(p.src.duration, q.src.duration)) return;
        if (best < 0 || Math.abs(q.src.duration - p.src.duration) < Math.abs(B.parts[best].src.duration - p.src.duration)) best = j;
      });
      if (best < 0) return null;
      used.add(best);
      map.push(best);
    }
    return map;
  };
  const sets = [];
  for (const m of mics) {
    const G = sets.find((x) => !x.mics.some((y) => y.pi === m.pi) && x.mics[0].parts.length === m.parts.length && match(x.mics[0], m));
    if (G) { G.mics.push(m); G.maps.push(match(G.mics[0], m)); }
    else sets.push({ mics: [m], maps: [m.parts.map((_, k) => k)] });
  }
  return sets;
}

/**
 * give each track the id its file(s) had when the project was last opened (prev: that opening's list, from the edit
 * history), new ones the next free id; then order them by id. Without this, files dropped in another order would
 * swap ids, and with them their volumes, offsets and mutes.
 */
function keepIds(list, prev, filesOf, prefix) {
  const byFile = new Map();
  for (const x of prev || []) for (const f of x.files || [x.file]) if (f && x.id) byFile.set(f, x.id);
  const used = new Set();
  for (const x of list) {
    const id = byFile.size ? filesOf(x).map((f) => byFile.get(f)).find((v) => v && !used.has(v)) : null;
    x.id = id || null;
    if (id) used.add(id);
  }
  let n = 0;
  for (const x of list) if (!x.id) { while (used.has(prefix + n)) n++; x.id = prefix + n; used.add(x.id); }
  list.sort((a, b) => Number(a.id.slice(prefix.length)) - Number(b.id.slice(prefix.length)));
}
function shiftEnv(env, offset) {
  const k = Math.round(offset / HOP);
  if (!k) return env;
  const out = new Float32Array(env.length);
  for (let f = 0; f < out.length; f++) out[f] = env[f - k] || 0;
  return out;
}


class App {
  constructor() {
    this.engine = new Engine();
    this.edit = emptyEdit();
    this.history = new History(() => this.edit, (e) => { this.edit = normalizeEdit(e); this.changed({ render: true }); });
    this.settings = { ...DEFAULT_SETTINGS };
    this.mics = []; this.cams = []; this.camGroups = []; this.people = []; this.partners = new Map();
    this.peaks = new Map(); this.peaksProgress = {};
    this.thumbs = new Map();
    this.duration = 0;
    this.map = TimeMap.identity(1);
    this.sel = null;
    this.activeT = "uploaded";
    this.wordStates = new Uint8Array(0);
    this.ver = 0; this.wver = 0;
    this.refineCutId = null;
    this.cmd = this.commands();
    this.save = debounce(() => this.saveNow(), 1500);
    this.startScreen = new StartScreen($("#start"), {
      onStart: (s) => this.openFromStart(s).catch((e) => this.fatal(e)),
      onOpenRecent: (p) => this.openRecent(p).catch((e) => this.fatal(e)),
    });
    addEventListener("keydown", (e) => this.onKey(e));
    addEventListener("beforeunload", (e) => {
      if (!this.project) return;
      this.rec?.add("leave");
      this.saveNow();
      if (this.localJob?.running || this.exporting) { e.preventDefault(); e.returnValue = ""; }
    });
    document.addEventListener("visibilitychange", () => {
      if (!this.project) return;
      this.rec.add(document.hidden ? "hidden" : "visible");
      if (document.hidden) this.save.flush();
    });
    // what the finished video shows at raw t: a camera chosen for that part, else the project's camera setting
    // ("auto" = whoever is talking, "both" = side by side, or one camera)
    this.camChoice = (raw) => {
      const o = camAt([], this.edit.cams, raw);
      const mode = o.override ? o.cam : this.edit.camMode || "auto";
      if (mode === "both" || this.camGroups.some((g) => g.id === mode)) return mode;
      return camAt(this.camPlan || [{ a: 0, b: this.duration, cam: this.camGroups[0]?.id || null }], [], raw).cam;
    };
    // the camera files on screen at raw t: the chosen camera's take that's running then. A camera with nothing at
    // that moment (between takes, or not started yet) gives way to one that has a picture.
    this.camsAt = (raw) => {
      const G = this.camGroups;
      if (!G.length) return [];
      const take = (g) => g.cams.find((c) => raw >= c.offset - 0.02 && raw < c.offset + c.duration) || null;
      const choice = G.length > 1 ? this.camChoice(raw) : G[0].id;
      if (choice === "both") {
        const all = G.map(take).filter(Boolean);
        if (all.length) return all.slice(0, 9).map((c) => c.id);       // side by side: up to nine (3 x 3)
      }
      const g = G.find((x) => x.id === choice) || G[0];
      const c = take(g) || G.map(take).find(Boolean);
      if (c) return [c.id];
      // nobody has a picture here: the take nearest in time
      let best = g.cams[0], bd = Infinity;
      for (const x of g.cams) { const d = Math.min(Math.abs(raw - x.offset), Math.abs(raw - x.offset - x.duration)); if (d < bd) { bd = d; best = x; } }
      return [best.id];
    };
    this.keymap = new Keymap();
    this.xfFor = (rawA, rawB) => {
      let best = null, bd = 0.05;
      for (const c of this.edit.cuts) { const d = Math.abs(c.a - rawA) + Math.abs(c.b - rawB); if (d < bd) { bd = d; best = c; } }
      return ((best ? best.xf ?? this.settings.xf : this.settings.xf) || 0) / 1000;
    };
  }

  fatal(e) {
    console.error(e);
    this.hideLoading();
    dialog({ title: "Something went wrong", body: [h("p", String(e?.message || e)), h("p.dim", "Your work so far is saved in this browser. Reload the page and open the project again.")] });
  }

  // ================================================================ opening

  async openFromStart(spec) {
    const media = spec.items.filter((x) => x.kind === "video" || x.kind === "audio");
    const sig = media.map((x) => `${x.file.name}|${x.file.size}`).sort().join("\n");
    const base = "p" + hash(sig);
    let id = base;
    let saved = null;
    let older = 0;
    try {
      // "Start over" keeps the earlier edit under its own id, so pick the newest edit of these same files
      const mine = (await store.listProjects()).filter((p) => p.id === base || p.id.startsWith(base + "-")).sort((a, b) => (b.updated || 0) - (a.updated || 0));
      if (mine.length) { id = mine[0].id; saved = await store.loadProject(id); older = mine.length - 1; }
    } catch { /* no storage */ }
    if (spec.log) {
      const fromLog = this.projectFromLog(spec.log, id);
      if (saved && (saved.updated || 0) > Date.parse(spec.log.exported || 0) + 1000) {
        const r = await dialog({
          title: "Which edit should continue?",
          body: [h("p", `This browser has a newer save of these files (${saved.edit?.cuts?.length || 0} cuts, ${new Date(saved.updated).toLocaleString()}).`),
            h("p", `The project file has ${spec.log.edit?.cuts?.length || 0} cuts (saved ${new Date(spec.log.exported).toLocaleString()}).`)],
          buttons: [{ label: "Cancel", value: null }, { label: "The project file", value: "file" }, { label: "This browser's save", value: "saved", primary: true }],
        });
        if (r === null) return;
        if (r === "file") saved = fromLog;
      } else saved = fromLog;
    } else if (saved) {
      const r = await dialog({
        title: "You've edited these files before",
        body: [h("p", h("b", saved.name), ` · ${saved.edit?.cuts?.length || 0} cuts · last edited ${new Date(saved.updated).toLocaleString()}`),
          h("p.dim", `“Start over” keeps that edit too: it stays in the list on the first screen${older ? ` (with ${older} older one${older > 1 ? "s" : ""})` : ""}.`)],
        buttons: [{ label: "Start over", value: "new" }, { label: "Continue that edit", value: "continue", primary: true }],
      });
      if (r === null) return;
      if (r === "new") { id = `${base}-${Date.now().toString(36)}`; saved = null; }
    }
    await this.open({ id, items: spec.items, name: spec.name, saved });
    const hs = spec.items.filter((x) => x.handle).map((x) => ({ name: x.file.name, size: x.file.size, kind: x.kind, person: x.person, handle: x.handle }));
    if (hs.length) store.saveHandles(id, hs);
  }

  async openRecent(p) {
    const hs = await store.getHandles(p.id);
    const files = [];
    if (hs?.length) {
      for (const x of hs) {
        try {
          let perm = await x.handle.queryPermission?.({ mode: "read" });
          if (perm !== "granted") perm = await x.handle.requestPermission?.({ mode: "read" });
          if (perm === "granted") files.push({ file: await x.handle.getFile(), kind: x.kind, person: x.person, handle: x.handle });
        } catch (e) { console.warn("handle", e); }
      }
    }
    const want = (p.files || []).filter((f) => f.kind !== "log");
    const have = (f) => files.some((x) => x.file.name === f.name && x.file.size === f.size);
    if (!files.length || !want.every(have)) {
      dialog({ title: `Open “${p.name}”`, body: [h("p", "Drop these same files on the page again (the browser can't open them by itself):"), h("ul", want.map((f) => h("li", f.name)))] });
      return;
    }
    const saved = await store.loadProject(p.id);
    await this.open({ id: p.id, items: files, name: saved?.name || p.name, saved });
  }

  projectFromLog(d, id) {
    const T = d.transcripts || {};
    const U = uploadedOf(T);                      // project files from early builds used another key
    const rv = U ?{ name: U.name, cues: (U.cueList || []).map((c, i) => ({ a: c[0], b: c[1], text: c[2], spk: c[3] ?? null, i })), words: unpackWords(U.words), fit: U.fit || { how: "from project file" } } : null;
    const lc = T.local ? { model: T.local.model, language: T.local.language, device: T.local.device, words: unpackWords(T.local.words), done: !!T.local.done, next: T.local.done ? d.duration : (T.local.words?.length ? T.local.words[T.local.words.length - 1][1] / 1000 : 0) } : null;
    const tracks = {};
    for (const t of d.tracks || []) tracks[t.id] = { gainDb: t.gainDb || 0, trimDb: t.trimDb ?? undefined, autoGain: t.autoGain ?? undefined, offset: t.offset || 0, parts: t.parts ? Object.fromEntries(t.parts.map((x) => [x.file, x.offset])) : undefined };
    return {
      id, name: d.project?.name, created: d.project?.created, updated: Date.parse(d.exported) || Date.now(),
      edit: d.edit, settings: d.settings, activeT: d.active === "local" ? "local" : "uploaded", transcripts: { uploaded: rv, local: lc }, tracks,
      camOffsets: Object.fromEntries((d.cams || []).map((c) => [c.id, c.offset || 0])), sync: d.sync || null, arranged: d.arranged || null,
      files: d.files || null,
      log: { events: d.events || [], sessions: d.sessions || [], listened: d.listened || [], listenedEdit: d.listenedEdit || [] },
      fromLog: true,
    };
  }

  showLoading(msg) { const el = $("#loading"); el.classList.remove("hidden"); el.replaceChildren(h("div.ld", h("div.spinner"), h("div.ld-msg", msg))); }
  setLoading(msg) { const m = $("#loading .ld-msg"); if (m) m.textContent = msg; }
  hideLoading() { $("#loading").classList.add("hidden"); }

  async open(o) {
    this.showLoading("Opening your files…");
    const S = o.saved;
    // the files keep the order they were first opened in, so every track keeps its id (and the edit's mutes their mic)
    const order = new Map((S?.files || []).map((f, k) => [`${f.name}|${f.size}`, k]));
    const rank = (x) => order.get(`${x.file.name}|${x.file.size}`) ?? 1e6;
    const media = o.items.filter((x) => x.kind === "video" || x.kind === "audio")
      .map((x, k) => ({ x, k })).sort((p, q) => rank(p.x) - rank(q.x) || p.k - q.k).map((e) => e.x);
    const subs = o.items.find((x) => x.kind === "subs");
    // how long each file is (reopened from the list of earlier edits, the files come without it)
    const savedFile = new Map((S?.files || []).map((f) => [`${f.name}|${f.size}`, f]));
    for (const x of media) if (!(x.duration > 0)) x.duration = savedFile.get(`${x.file.name}|${x.file.size}`)?.duration || undefined;
    // who has which tracks: one lane per recording, a recording that stopped and started again is one lane of takes
    // (the transcript's length helps tell takes from recordings running together)
    const subsDur = subs ? subs.duration || savedFile.get(`${subs.file.name}|${subs.file.size}`)?.duration || 0 : 0;
    const plan = planTracks(media.map((x, k) => ({ id: k, kind: x.kind, name: x.file.name, person: x.person, duration: x.duration })), { session: subsDur });
    const people = plan.people.map((p, i) => ({ name: p.name, color: COLORS[i % COLORS.length] }));
    // cameras: one per video file
    this.cams = [];
    const camOf = new Map();
    for (const pc of plan.cams) {
      const v = media[pc.id];
      this.setLoading(`Reading ${people[pc.pi].name}'s video…`);
      const url = URL.createObjectURL(v.file);
      let mp4 = null;
      try { mp4 = await parseMp4(v.file); } catch (e) { console.warn("mp4", e); }
      const vt = mp4?.tracks.find((t) => t.handler === "vide");
      let dur = vt?.duration;
      if (!dur) { const m = await videoMeta(v.file); URL.revokeObjectURL(m.url); dur = m.duration; }
      const c = { id: "v" + this.cams.length, pi: pc.pi, group: pc.group, label: people[pc.pi].name, color: people[pc.pi].color, file: v.file, url, mp4, fps: vt?.fps || null, width: vt?.width || 0, height: vt?.height || 0, duration: dur || 0, offset: 0 };
      this.cams.push(c);
      camOf.set(pc.id, c);
    }
    // an edit refers to its cameras by id: each file keeps the id it had when the edit was made
    const prevOpen = [...(S?.log?.events || [])].reverse().find((e) => e.k === "open");
    keepIds(this.cams, prevOpen?.cams, (c) => [c.file.name], "v");
    this.fps = this.cams.find((c) => c.fps)?.fps || null;
    if (this.fps) this.fps = Math.abs(this.fps - Math.round(this.fps)) < 0.02 ? Math.round(this.fps) : Math.round(this.fps * 1000) / 1000;
    // the camera lanes: the takes of one camera share a lane; a person filmed by two cameras at once gets two
    this.camGroups = [];
    for (const c of this.cams) {
      let g = this.camGroups.find((x) => x.key === c.group);
      if (!g) { g = { key: c.group, id: c.id, pi: c.pi, label: c.label, color: c.color, cams: [] }; this.camGroups.push(g); }
      g.cams.push(c);
    }
    const gl = new Map();
    for (const g of this.camGroups) { const n = gl.get(g.label) || 0; gl.set(g.label, n + 1); if (n) g.label += ` ${n + 1}`; for (const c of g.cams) { c.label = g.label; c.groupId = g.id; } }
    // a take's audio file and its video file belong together: moving one moves the other
    this.partners = new Map();
    for (const [vid, aid] of Object.entries(plan.pairs)) { const v = media[vid].file, a = media[aid].file; this.partners.set(v, a); this.partners.set(a, v); }
    // mics: the separate audio files, else the video's own sound
    this.mics = [];
    for (const mp of plan.mics) {
      const parts = [];
      for (const id of mp.parts) {
        const x = media[id], cam = camOf.get(id);
        this.setLoading(`Opening ${people[mp.pi].name}'s sound…`);
        let src;
        try { src = await openAudio(x.file, { mp4: cam?.mp4 || null }); }
        catch (e) { console.warn(e); toast(`Couldn't read the sound of ${x.file.name}: ${e.message || e}`, { kind: "error", ms: 7000 }); continue; }
        const url = cam ? cam.url : URL.createObjectURL(x.file);
        const el = new Audio(); el.preload = "auto"; el.src = url;
        parts.push({ file: x.file, src, url, el, offset: 0, fromVideo: !!cam });
      }
      if (!parts.length) continue;
      const m = { id: "m" + this.mics.length, pi: mp.pi, label: people[mp.pi].name, color: people[mp.pi].color, parts, gainDb: 0, mute: false, solo: false, offset: 0, amp: 1, db: false };
      if (parts.length === 1) Object.assign(m, { file: parts[0].file, src: parts[0].src, url: parts[0].url, el: parts[0].el, fromVideo: parts[0].fromVideo });
      else {
        // until the sound is read and the takes are placed by it: one after another, in file-name order
        let at = 0;
        for (const p of parts) { p.offset = at; at += p.src.duration; }
        Object.assign(m, { file: null, src: new PartsSource(parts), url: null, el: null, fromVideo: parts.every((p) => p.fromVideo), takes: true });
      }
      this.mics.push(m);
    }
    // (and its mics: the mutes in the edit belong to one mic each)
    keepIds(this.mics, prevOpen?.mics, (m) => m.parts.map((p) => p.file.name), "m");
    const labels = new Map();
    for (const m of this.mics) { const n = labels.get(m.label) || 0; labels.set(m.label, n + 1); if (n) m.label += ` ${n + 1}`; }
    if (!this.mics.length) { this.hideLoading(); dialog({ title: "No sound found", body: h("p", "None of the files had sound this browser can read. Add the audio files (.wav) or the videos (.mp4).") }); return; }
    if (plan.left.length) toast(`Left out ${plan.left.map((l) => media[l.id].file.name).join(", ")}: it sounds like everyone mixed together, and the separate mics are here.`, { ms: 9000 });

    // restore or start the project
    renameOldTranscriptKey(S);
    this.project = {
      id: o.id, name: S?.name || o.name, editor: `device-${deviceId()}`, device: deviceId(), created: S?.created || Date.now(), updated: Date.now(), app: APP_VERSION,
      files: media.concat(o.items.filter((x) => x.kind !== "video" && x.kind !== "audio")).map((x) => ({ name: x.file.name, size: x.file.size, lastModified: x.file.lastModified, kind: x.kind, person: x.person || null, duration: x.duration || null })),
      people: people.map((p) => ({ name: p.name, color: p.color })),
      duration: 0,
      transcripts: { uploaded: S?.transcripts?.uploaded || null, local: S?.transcripts?.local || null },
      ui: S?.ui || {},
      sync: S?.sync || null,
      arranged: S?.arranged || null,
    };
    // where each file sits in time (lined up by the app, or moved by hand)
    for (const c of this.cams) c.offset = Number(S?.camOffsets?.[c.id]) || 0;
    this.people = this.project.people;
    this.edit = normalizeEdit(S?.edit);
    this.settings = { ...DEFAULT_SETTINGS, ...(S?.settings || {}) };
    bumpUid([...this.edit.cuts, ...this.edit.mutes, ...this.edit.fixes, ...this.edit.cams, ...this.edit.notes].map((x) => x.id));
    // volume = automatic level (unless switched off) + the person's own adjustment ("trim")
    for (const m of this.mics) {
      const t = S?.tracks?.[m.id];
      m.trimDb = 0;
      if (t?.trimDb != null) m.trimDb = t.trimDb;
      else if (t?.autoGain != null) m.trimDb = clamp((t.gainDb || 0) - t.autoGain, -24, 24);
      // saved by a build before 1.0 (one volume number): keep the loudness it had, once the automatic level is known
      else if (t?.gainDb) m.legacyDb = t.gainDb;
      if (t) { m.offset = t.offset || 0; m.amp = t.amp || 1; m.db = !!t.db; }
      m.autoDb = 0; m.gainDb = m.legacyDb ?? m.trimDb;
      if (m.takes) {
        for (const p of m.parts) { const at = t?.parts?.[p.file.name]; if (Number.isFinite(at)) p.offset = at; }
        m.offset = 0;
        m.src.refresh();
      }
    }
    // a take's camera starts where its sound does (until the camera is lined up with the sound): the video recorded
    // with that audio file, or the video the sound is from
    if (!S?.camOffsets) for (const m of this.mics) for (const p of m.parts) {
      for (const c of this.cams) if (c.file === p.file || c.file === this.partners.get(p.file)) c.offset = m.takes ? p.offset : m.offset;
    }
    this.duration = this.project.duration = this.fileEnd();
    this.rec = new Recorder(S?.log);
    if (subs) {
      const R = this.project.transcripts.uploaded;
      // a project rebuilt from a log has the words (with their fitted timings) but not the caption lines
      if (R && R.name === subs.file.name && R.words?.length && !R.cues?.length) R.cues = parseSubtitles(await subs.file.text());
      if (!R || R.name !== subs.file.name || !R.words?.length) {
        this.setLoading("Reading the transcript…");
        const cues = parseSubtitles(await subs.file.text());
        if (R && R.name !== subs.file.name) this.edit.fixes = this.edit.fixes.filter((f) => f.t !== "uploaded");
        this.project.transcripts.uploaded = { name: subs.file.name, cues, words: cuesToWords(cues), fit: null };
      }
    }
    const T = this.project.transcripts;
    this.activeT = S?.activeT && T[S.activeT]?.words?.length ? S.activeT : T.uploaded?.words?.length ? "uploaded" : "local";

    // build the editor
    this.engine.setTracks(this.mics);
    this.engine.setPlan({ mode: "edit", duration: this.duration, xfFor: this.xfFor });
    this.captions = new Captions(this);
    this.buildUI();
    this.startScreen.hide();
    $("#editor").classList.remove("hidden");
    this.hideLoading();
    this.wordsChanged();
    this.changed({ render: true, quiet: true });
    this.timeline.fit();
    this.rec.add("open", {
      app: APP_VERSION, resumed: !!S, fromLog: !!S?.fromLog, device: this.project.device, project: this.project.name,
      files: this.project.files.map((f) => ({ name: f.name, size: f.size, kind: f.kind, person: f.person })),
      mics: this.mics.map((m) => ({ id: m.id, label: m.label, file: m.parts[0].file.name, ...(m.takes ? { files: m.parts.map((p) => p.file.name) } : {}), kind: m.src.kind, sr: m.src.sr, mode: m.src.mode || null, dur: m.src.duration })),
      cams: this.cams.map((c) => ({ id: c.id, label: c.label, lane: c.groupId, file: c.file.name, fps: c.fps, dur: c.duration })),
      duration: this.duration, cuts: this.edit.cuts.length,
    });
    this.loop();
    clearInterval(this._listenTimer);
    this._listenTimer = setInterval(() => this.trackListening(), 50);
    for (const c of this.cams) this.thumbs.set(c.id, new Thumbnailer(c.url, { width: 112, onReady: throttle(() => this.timeline.requestDraw(), 120) }));
    this.loadPeaks();
    store.persist();
    this.save();
  }

  async loadPeaks() {
    // each file's waveform is read once (and kept in this browser); a lane of takes puts its takes' waveforms in place
    const readPart = async (m, p, k) => {
      const sig = `${fileSig(p.file)}|${PEAKS_VERSION}`;
      let pk = await store.getPeaks(sig);
      if (!pk) {
        const t0 = performance.now();
        // the progress report is throttled: a late one must not bring back "Reading the sound…" after it's done
        let reading = true;
        try {
          pk = await buildPeaks(p.src, throttle((f) => { if (!reading) return; this.peaksProgress[m.id] = (k + f) / m.parts.length; this.timeline.requestDraw(); this.updateStatus(); }, 250), () => !this.project);
        } finally { reading = false; }
        this.rec.add("peaks", { mic: m.id, file: p.file.name, secs: Math.round(performance.now() - t0) / 1000, kind: p.src.kind, mode: p.src.mode || null });
        store.putPeaks(sig, pk);
      }
      p.pk = pk;
    };
    const one = async (m) => {
      if (!m.parts.every((p) => p.pk)) this.peaksProgress[m.id] = 0;
      try {
        for (const [k, p] of m.parts.entries()) if (!p.pk) await readPart(m, p, k);
      } catch (e) {
        console.error(e);
        m.peaksFailed = true;
        this.timeline.requestDraw();
        toast(`Couldn't read all of ${m.label}'s sound: ${e.message || e}`, { kind: "error", ms: 8000 });
        return;
      } finally {
        delete this.peaksProgress[m.id];
        this.updateStatus();
      }
      const pk = m.takes ? this.composeTakes(m) : m.parts[0].pk;
      this.peaks.set(m.id, pk);
      m.peak = speechPeak(pk.env);
      m.norm = displayGain(m.peak);
      this.timeline.requestDraw();
      this.updateStatus();
    };
    await Promise.all(this.mics.map(one));
    this.autoLevel();
    this.timeline.setLanes(this.lanes);          // lane heads show the "shown ×N" note and the auto volume
    this.onPeaksReady();
    this.maybeArrange();
  }

  /** the waveform of a lane of takes, each take's own waveform at its place in time */
  composeTakes(m) {
    return composePeaks(m.parts.map((p) => ({ pk: p.pk, offset: p.offset })), m.src.sr, m.src.n);
  }

  /**
   * Automatic volume: every voice at the same average loudness. Measured on the stretches where that mic's own
   * person is talking (each mic compared with its own level, so the other person's voice leaking into it doesn't
   * count), then each mic is raised or lowered to a common target. The user's own volume trim comes on top;
   * a limiter on the output keeps the louder result from clipping.
   */
  autoLevel() {
    const envs = this.envs();
    if (envs.some((e) => !e)) return;
    const levels = speechLoudness(envs);
    const on = this.settings.autoVolume !== false;
    for (const [k, m] of this.mics.entries()) {
      const L = levels[k];
      m.speechDb = Number.isFinite(L) ? Math.round(L * 10) / 10 : null;
      m.autoDb = on && Number.isFinite(L) ? Math.round(clamp(TARGET_SPEECH_DB - L, -15, 40) * 2) / 2 : 0;
      if (m.legacyDb != null) {
        m.trimDb = Math.round(clamp(m.legacyDb - m.autoDb, -24, 24) * 2) / 2;
        this.rec.add("volume-migrated", { track: m.id, was: m.legacyDb, autoDb: m.autoDb, trimDb: m.trimDb });
        delete m.legacyDb;
      }
      m.gainDb = m.autoDb + (m.trimDb || 0);
    }
    this.rec.add("auto-volume", { on, target: TARGET_SPEECH_DB, mics: this.mics.map((m) => ({ id: m.id, label: m.label, speechDb: m.speechDb, autoDb: m.autoDb, trimDb: m.trimDb || 0 })) });
    this.engine.applyGains();
  }

  setAutoVolume(on, ctl) {
    this.settings.autoVolume = !!on;
    this.log("setting", { key: "autoVolume", to: !!on, ctl });
    this.autoLevel();
    this.timeline.setLanes(this.lanes);
    this.save();
  }

  envs() { return this.mics.map((m) => { const pk = this.peaks.get(m.id); return pk ? shiftEnv(pk.env, m.offset || 0) : null; }); }

  onPeaksReady() {
    const envs = this.envs();
    if (envs.some((e) => !e)) return;
    const thrs = envs.map(speechThreshold);
    this.envCache = { envs, thrs };
    this.voiceCurves(envs);
    const trackCam = this.mics.map((m) => this.camGroups.find((g) => g.pi === m.pi)?.id || null);
    this.camPlan = autoCamPlan(envs, thrs, trackCam, this.duration, this.camGroups.map((g) => g.id));
    const T = this.project.transcripts;
    const R = T.uploaded;
    if (R && !R.fit && R.words.length) {
      // who says each caption line, from the mics; word times stay the caption lines' own (see timing.js)
      const t0 = performance.now();
      const r = captionSpeakers(R.words, R.cues, envs);
      for (const w of R.words) w.spk = this.mics[w.spk]?.pi ?? 0;
      this.speakerNamesFromCues(R);
      R.fit = { how: "speakers", lines: r.lines, at: Date.now() };
      this.rec.add("fit", { tr: "uploaded", how: "speakers", lines: r.lines, words: R.words.length, ms: Math.round(performance.now() - t0) });
    }
    if (T.local?.words?.length && T.local.words.some((w) => w.spk === undefined)) this.localSpeakers(T.local.words);
    this.wordsChanged();
    this.changed({ render: true, quiet: true });
    this.updateStatus();
  }

  /**
   * Voice cleanup (voice.js): each mic's rumble filter, smart mute between phrases and gentle compression, worked out
   * from its loudness on the episode's clock. Playback and every export use the same curves.
   */
  voiceCurves(envs = this.envs()) {
    const on = this.settings.voice !== false;
    const t0 = performance.now();
    for (const [k, m] of this.mics.entries()) m.curve = on && envs[k] ? voiceCurve(envs[k], m.speechDb) : null;
    if (on) this.rec.add("voice", { ms: Math.round(performance.now() - t0), mics: this.mics.map((m) => ({ id: m.id, speechDb: m.speechDb ?? null })) });
  }

  setVoice(on, ctl) {
    this.settings.voice = !!on;
    this.log("setting", { key: "voice", to: !!on, ctl });
    this.voiceCurves();
    if (this.engine.playing && !this.engine.preview) this.engine.play(this.engine.rawNow());
    this.save();
  }

  /** cues with "Name:" or <v Name> -> that person (wins over loudness) */
  speakerNamesFromCues(R) {
    if (!R.cues?.some((c) => c.spk)) return;
    const idx = (name) => {
      let best = -1, bs = 0.6;
      this.people.forEach((p, i) => { const s = Math.max(similarity(normWord(p.name), normWord(name)), normWord(name).startsWith(normWord(p.name).split(" ")[0]) ? 0.9 : 0); if (s > bs) { bs = s; best = i; } });
      return best;
    };
    const m = new Map();
    for (const c of R.cues) if (c.spk && !m.has(c.spk)) m.set(c.spk, idx(c.spk));
    for (const w of R.words) { const c = R.cues[w.c]; const k = c?.spk ? m.get(c.spk) : -1; if (k >= 0) w.spk = k; }
  }

  localSpeakers(words) {
    if (!this.envCache) return;
    assignSpeakers(words, this.envCache.envs);
    for (const w of words) w.spk = this.mics[w.spk]?.pi ?? 0;
  }

  // ================================================================ lining up the cameras with the sound

  /**
   * The clock everything is lined up to: the separate audio files (they come from one recorder or one recording app),
   * else the first video's own sound. -> {mics, env} or null while the sound is still being read
   */
  syncReference() {
    const sep = this.mics.filter((m) => !m.fromVideo);
    const refMics = sep.length ? sep : this.mics.slice(0, 1);
    const all = this.envs();
    const envs = refMics.map((m) => all[this.mics.indexOf(m)]);
    return refMics.length && envs.every(Boolean) ? { mics: refMics, env: sumEnvs(envs) } : null;
  }

  /** a camera's own sound as a loudness curve on the camera's own clock; null if it has no sound this app can read */
  async camEnv(c, onProgress) {
    const own = this.partOf(c.file);
    if (own) return own.p.pk?.env || null;                   // this video is also a mic (or a take of one): its sound is read already
    const sig = `${fileSig(c.file)}|env1`;
    const cached = await store.getPeaks(sig);
    if (cached instanceof Float32Array && cached.length) return cached;
    let src = null;
    try { src = await Mp4AudioSource.open(c.file, c.mp4 || undefined); } catch (e) { console.warn("camera sound", e); }
    if (!src) return null;
    const env = await buildEnv(src, onProgress, () => !this.project);
    store.putPeaks(sig, env);
    return env;
  }

  /** the first time a project with cameras is opened: line them up if they were started at other moments */
  maybeAutoSync() {
    // (an edit from before 1.1 whose cameras were moved by hand keeps them where they are)
    if (!this.cams.length || this.project.sync || (!this.project.arranged && this.cams.some((c) => c.offset))) return;
    this.syncCameras({ auto: true }).catch((e) => { console.warn("line up", e); this.syncStatus = ""; this.updateStatus(); });
  }

  /**
   * Compare each camera's own sound with the reference (syncReference). Where the match is clear, the camera moves into
   * place, together with its sound when that video is also one of the mics. auto: the check on first opening (it acts
   * only on shifts of 80 ms or more, and says what it did, with Undo); only: one camera, asked for from its lane.
   */
  async syncCameras({ only = null, auto = false } = {}) {
    if (this.syncing) return null;
    const ref = this.syncReference();
    if (!ref) { if (!auto) toast("Wait a moment until the sound is read."); return null; }
    const todo = this.cams.filter((c) => (!only || c.id === only) && !ref.mics.some((m) => m.parts.some((p) => p.file === c.file)));
    if (!todo.length) {
      if (only) toast("Everything else is lined up to this camera's own sound, so it stays where it is.", { ms: 5000 });
      return null;
    }
    this.syncing = true;
    const results = {};
    const t0 = performance.now();
    try {
      for (const [k, c] of todo.entries()) {
        const show = (p) => { if (!this.syncing) return; this.syncStatus = `Lining up the camera${todo.length > 1 ? "s" : ""} with the sound… ${Math.round(((k + p) / todo.length) * 100)}%`; this.updateStatus(); };
        show(0);
        let env = null;
        try { env = await this.camEnv(c, throttle(show, 300)); } catch (e) { if (!this.project) return null; console.warn("camera sound", e); }
        if (!this.project) return null;
        const r = env ? findLag(ref.env, env) : null;
        results[c.id] = r ? { ...r } : { none: true, why: env ? "too short" : "no sound" };
      }
    } finally {
      this.syncing = false;
      this.syncStatus = "";
      this.updateStatus();
    }
    const before = new Map(this.cams.map((c) => [c.id, c.offset || 0]));
    const moved = [], unsure = [], already = [];
    // a camera recorded with an audio file (or one take of several) already sits where that recording does
    const placed = (c) => this.partners.has(c.file) || (this.camGroups.find((g) => g.id === c.groupId)?.cams.length || 0) > 1;
    for (const c of todo) {
      const r = results[c.id];
      if (!r.sure) { unsure.push(c); continue; }
      const d = r.lag - (c.offset || 0);
      if ((auto && Math.abs(d) < 0.08) || Math.abs(d) < 0.01) { already.push(c); r.applied = false; continue; }
      this.setFileOffset(c.file, r.lag);
      r.applied = true;
      moved.push({ c, from: before.get(c.id), to: r.lag });
    }
    this.project.sync = { at: Date.now(), cams: { ...(this.project.sync?.cams || {}), ...results } };
    this.log("sync", { auto, only, ms: Math.round(performance.now() - t0), ref: ref.mics.map((m) => m.id), results });
    this.save();
    const undo = () => {
      for (const { c, from } of moved) this.setFileOffset(c.file, from);
      for (const { c } of moved) if (this.project.sync.cams[c.id]) this.project.sync.cams[c.id].undone = true;
      this.log("sync-undo", { cams: moved.map((x) => x.c.id) });
      this.save();
      toast(moved.length > 1 ? "The cameras are back where they were." : "The camera is back where it was.");
    };
    const when = (to) => `${fmtShift(to)} ${to > 0 ? "after" : "before"} the sound`;
    const cam = (c) => { const tk = this.takeName(c.file); return `${c.label}'s camera${tk ? ` (${tk})` : ""}`; };
    const change = (x) => (placed(x.c) ? `moved ${fmtShift(x.to - x.from)} ${x.to > x.from ? "later" : "earlier"}` : `started ${when(x.to)}`);
    if (moved.length) {
      const msg = moved.length === 1 ? `Lined up ${cam(moved[0].c)} with the sound (${placed(moved[0].c) ? change(moved[0]) : `it was ${change(moved[0])}`}).`
        : moved.length <= 3 ? `Lined up ${moved.length} cameras with the sound (${moved.map((x) => `${cam(x.c)}: ${change(x)}`).join(", ")}).`
        : `Lined up ${moved.length} cameras with the sound.`;
      toast(msg, { kind: "ok", ms: 10000, action: { label: "Undo", run: undo }, key: "sync" });
    } else if (!auto && already.length) toast(`${already[0].label}'s camera already lines up with the sound.`, { ms: 4000, key: "sync" });
    else if (!auto && unsure.length) toast(`Couldn't tell where ${unsure[0].label}'s camera lines up: its sound doesn't clearly match the mics. Move it by hand instead (right-click its lane).`, { kind: "error", ms: 9000, key: "sync" });
    else if (auto && unsure.length) {
      // only worth a word when the lengths suggest the files were started at different moments
      const len = Math.max(...this.mics.map((m) => m.src.duration));
      const off = unsure.filter((c) => !placed(c) && Math.abs((c.duration || len) - len) > 1.5);
      if (off.length) toast(`Couldn't line up ${off[0].label}'s camera with the sound by itself. If the picture is out of step with the voices, right-click its lane to move it.`, { ms: 10000, key: "sync" });
    }
    return results;
  }

  /** the episode runs from 0 (where the sound starts) to where the last file ends, each file at its place in time */
  fileEnd() {
    return Math.max(0.001, ...this.mics.map((m) => m.src.duration + (m.offset || 0)), ...this.cams.map((c) => (c.duration || 0) + (c.offset || 0)));
  }

  /** the mic (and the take in it) a file is the sound of -> {m, p} or null */
  partOf(file) {
    for (const m of this.mics) { const p = m.parts.find((x) => x.file === file); if (p) return { m, p }; }
    return null;
  }

  /** where a file sits in time now */
  offsetOf(file) {
    const c = this.cams.find((x) => x.file === file);
    if (c) return c.offset || 0;
    const o = this.partOf(file);
    return o ? (o.m.takes ? o.p.offset : o.m.offset || 0) : 0;
  }

  /** "take 2" of a lane of takes (counted in time order), or "" */
  takeName(file) {
    const o = this.partOf(file);
    if (o?.m.takes) return `take ${[...o.m.parts].sort((x, y) => x.offset - y.offset).indexOf(o.p) + 1}`;
    const c = this.cams.find((x) => x.file === file);
    const g = c && this.camGroups.find((x) => x.id === c.groupId);
    return g && g.cams.length > 1 ? `take ${[...g.cams].sort((x, y) => x.offset - y.offset).indexOf(c) + 1}` : "";
  }

  /** move a file in time: its picture (if it's a camera) and its sound (if it's a mic) together */
  setFileOffset(file, offset) { this.moveFiles([[file, offset]]); }

  /** move a take in time: its audio file and its video file together */
  moveTake(file, offset) {
    const mate = this.partners.get(file), d = offset - this.offsetOf(file);
    this.moveFiles(mate ? [[file, offset], [mate, this.offsetOf(mate) + d]] : [[file, offset]]);
  }

  /** [[file, offset], ...] -> every picture and sound of those files moves, then the rest follows once */
  moveFiles(moves) {
    let sound = false;
    for (const [file, to] of moves) {
      const offset = Math.round(to * 1000) / 1000;
      for (const c of this.cams) {
        if (c.file !== file) continue;
        c.offset = offset;
        const mc = this.monitor?.cams.find((x) => x.id === c.id);
        if (mc) mc.offset = offset;
      }
      for (const m of this.mics) {
        if (m.takes) { for (const p of m.parts) if (p.file === file) { p.offset = offset; m.moved = sound = true; } }
        else if (m.file === file) { m.offset = offset; this.timeline.pcmView.delete(m.id); sound = true; }
      }
    }
    for (const m of this.mics) {
      if (!m.moved) continue;
      delete m.moved;
      m.src.refresh();
      if (m.parts.every((p) => p.pk)) this.peaks.set(m.id, this.composeTakes(m));
      this.timeline.pcmView.delete(m.id);
    }
    const end = this.fileEnd();
    if (Math.abs(end - this.duration) > 0.0005) {
      // a file that ran on past the others (or stopped short) now ends somewhere else: so does the episode
      this.duration = this.project.duration = end;
      this.engine.setPlan({ duration: end });
      if (this.engine.rawNow() > end) this.engine.seek(end);
      this.changed({ quiet: true });
      this.timeline.clampView();
    }
    if (sound) this.onPeaksReady();                // who talks when (and so the automatic camera) follows the sound
    if (this.engine.playing && !this.engine.preview) this.engine.play(this.engine.rawNow());
    this.timeline.requestDraw();
    this.save();
  }

  // ================================================================ placing takes in time

  /** the first time: put every lane of takes where its takes happened, then line up the cameras */
  maybeArrange() {
    if (this.project.arranged || !this.mics.some((m) => m.takes)) { this.maybeAutoSync(); return; }
    this.arrangeTakes({ auto: true }).catch((e) => console.warn("placing takes", e)).finally(() => this.maybeAutoSync());
  }

  /**
   * Where each take of a lane of takes goes (arrange.js): matched to the other people's sound, or to the turns of the
   * conversation (and the transcript). A take's video moves with its sound. Says what it did, with Undo.
   */
  async arrangeTakes({ only = null, auto = false } = {}) {
    const todo = this.mics.filter((m) => m.takes && (!only || m.id === only) && m.parts.every((p) => p.pk));
    if (!todo.length) { if (!auto) toast("Wait a moment until the sound is read."); return null; }
    this.syncStatus = `Placing ${todo[0].label}'s takes in time…`;
    this.updateStatus();
    await new Promise((r) => setTimeout(r, 30));
    if (!this.project) return null;
    const t0 = performance.now();
    const R = this.project.transcripts.uploaded;
    const cues = R?.cues?.length ? R.cues : null;
    // where every take and its video were, for Undo
    const before = new Map();
    for (const m of todo) for (const p of m.parts) {
      before.set(p.file, this.offsetOf(p.file));
      const mate = this.partners.get(p.file);
      if (mate) before.set(mate, this.offsetOf(mate));
    }
    const results = {}, alone = new Set(), done = new Set(), groups = [];
    try {
      // when the whole session was stopped and started again, everyone's take 1 ran together, take 2 too, and so on:
      // each such set is placed as one (all its sound at once). Then one person after another, each against the
      // people already placed.
      for (const { mics: G, maps } of only ? todo.map((m) => ({ mics: [m], maps: [m.parts.map((_, k) => k)] })) : takeSets(todo)) {
        const inG = new Set(G);
        const others = this.mics.filter((x) => !inG.has(x) && !G.some((m) => m.pi === x.pi) && this.peaks.get(x.id) && (!x.takes || done.has(x) || only))
          .map((x) => ({ env: this.peaks.get(x.id).env, offset: x.offset || 0 }));
        if (!others.length && !cues) for (const m of G) alone.add(m);   // nothing to compare with: one after another it is
        const end = Math.max(0, ...this.mics.filter((x) => !inG.has(x)).map((x) => (x.offset || 0) + x.src.duration));
        const part = (i, k) => G[i].parts[maps[i][k]];
        const takes = G[0].parts.map((_, k) => ({ id: k, env: sumEnvs(G.map((m, i) => part(i, k).pk.env)), dur: Math.max(...G.map((m, i) => part(i, k).src.duration)) }));
        const out = placeTakes({ takes, others, cues, end });
        const moves = [];
        G.forEach((m, i) => {
          const res = [];
          out.forEach((o, k) => {
            const p = part(i, k), mate = this.partners.get(p.file);
            res[maps[i][k]] = { file: p.file.name, offset: o.offset, how: o.how, snap: o.snap, sure: o.sure, r: Math.round(o.r * 1000) / 1000, ...(G.length > 1 ? { with: G.filter((x) => x !== m).map((x) => x.id) } : {}) };
            moves.push([p.file, o.offset]);
            if (mate) moves.push([mate, this.offsetOf(mate) + o.offset - p.offset]);
          });
          results[m.id] = res;
        });
        this.moveFiles(moves);
        for (const m of G) done.add(m);
        groups.push(G);
      }
    } finally {
      this.syncStatus = "";
      this.updateStatus();
    }
    this.project.arranged = { at: Date.now(), mics: { ...(this.project.arranged?.mics || {}), ...results } };
    this.log("arrange", { auto, only, ms: Math.round(performance.now() - t0), results });
    this.save();
    const undo = () => {
      this.moveFiles([...before.entries()]);
      for (const m of todo) for (const r of this.project.arranged.mics[m.id] || []) r.undone = true;
      this.log("arrange-undo", { mics: todo.map((m) => m.id) });
      this.save();
      toast("The takes are back where they were.");
    };
    // what happened, in words
    const fix = "If the conversation sounds out of step, right-click a take to move it.";
    const and = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : xs[0]);
    // one line per set of takes placed together ("Placed Sam's and Jo's takes…")
    const lines = groups.map((G) => {
      const m = G[0], res = results[m.id];
      const who = and(G.map((x) => `${x.label}'s`));
      const each = G.length > 1 ? "everyone's " : "the ";
      if (alone.has(m)) return `Put ${who} ${res.length} takes one after another, in file-name order.`;
      const sorted = res.map((r) => r).sort((a, b) => a.offset - b.offset);
      const unsure = sorted.map((r, i) => (r.sure ? null : ordinal(i + 1))).filter(Boolean);
      const where = sorted.slice(1).map((r, i) => `${i ? "the " : each}${ordinal(i + 2)} starts at ${fmtTime(r.offset, { dec: 1 })}`).join(", ");
      if (!unsure.length) return `Placed ${who} ${res.length} takes where they happened in the conversation${where ? ` (${where})` : ""}.`;
      if (unsure.length === res.length) return `Couldn't tell for sure where ${who} takes go, so they're one after another, in file-name order. ${fix}`;
      return `Placed ${who} takes, but couldn't tell for sure where the ${and(unsure)} ${unsure.length > 1 ? "go, so those follow" : "goes, so it follows"} the file-name order. ${fix}`;
    });
    const sure = todo.every((m) => alone.has(m) || results[m.id].every((r) => r.sure));
    toast(lines.join(" "), { kind: sure ? "ok" : undefined, ms: 12000, action: { label: "Undo", run: undo }, key: "arrange" });
    return results;
  }

  // ================================================================ derived state

  wordsOf(t) { return this.project?.transcripts?.[t]?.words || []; }
  words() { return this.wordsOf(this.activeT); }

  /** transcript words changed (fit, new transcript, switch) -> recompute everything that hangs on them */
  wordsChanged() {
    this.wver++;
    this._sg = null;
    this._fx = null;
  }

  suggestions() {
    const key = `${this.activeT}:${this.wver}`;
    if (this._sg?.key !== key) {
      const list = findSuggestions(this.words(), this.activeT, { pauseMin: this.settings.pauseMin });
      const byWord = new Map();
      for (const s of list) if (s.reason !== "pause") for (let i = s.i0; i <= s.i1; i++) byWord.set(i, s);
      this._sg = { key, list, byWord };
    }
    return this._sg.list;
  }
  suggByWord() { this.suggestions(); return this._sg.byWord; }

  suggCut(s) {
    if (s.reason === "pause") {
      let ov = 0;
      for (const c of this.edit.cuts) ov += Math.max(0, Math.min(s.b, c.b) - Math.max(s.a, c.a));
      return ov > (s.b - s.a) * 0.5;
    }
    for (let i = s.i0; i <= s.i1; i++) if (this.wordStates[i] !== 1) return false;
    return true;
  }

  fixMap() {
    const key = `${this.activeT}:${this.ver}`;
    if (this._fx?.key !== key) this._fx = { key, map: fixIndex(this.edit, this.activeT) };
    return this._fx.map;
  }

  /** words in [a,b] as text (fixes applied); spk = only that person's words */
  wordsText(a, b, minFrac = 0.5, spk = null) {
    const W = this.words(), fx = this.fixMap();
    const out = [];
    let skipTo = -1;
    for (const i of wordsInRange(W, a, b, minFrac)) {
      if (i <= skipTo) continue;
      if (spk !== null && W[i].spk !== spk) continue;
      const f = fx.get(i);
      if (f) { out.push(f.to); skipTo = f.i1; } else out.push(W[i].w);
    }
    return out.join(" ");
  }
  /** n words before (n<0) or after (n>0) raw t */
  ctxText(t, n) {
    const W = this.words();
    if (!W.length) return "";
    if (n < 0) { const i = lowerBound(W, (w) => w.e > t + 0.01); return W.slice(Math.max(0, i + n), i).map((w) => w.w).join(" "); }
    const i = lowerBound(W, (w) => w.s >= t - 0.01);
    return W.slice(i, i + n).map((w) => w.w).join(" ");
  }
  timingSrc(a, b) {
    const W = this.words(), c = {};
    for (const i of wordsInRange(W, a - 0.3, b + 0.3, 0.01)) c[W[i].src] = (c[W[i].src] || 0) + 1;
    return Object.entries(c).sort((p, q) => q[1] - p[1])[0]?.[0] || null;
  }
  /** room (ms) between a cut edge and the nearest word on the kept side: + = gap left, - = into the word */
  nearWord(edge, t) {
    const W = this.words();
    if (!W.length) return null;
    const isCut = (w) => {                          // checked against the cuts as they are now (wordStates may be a step behind)
      const e = Math.max(w.e, w.s + 0.02);
      let ov = 0;
      for (const c of this.edit.cuts) if (c.b > w.s && c.a < e) ov += Math.min(e, c.b) - Math.max(w.s, c.a);
      return ov / (e - w.s) >= 0.6;
    };
    if (edge === "a") {
      let i = lowerBound(W, (w) => w.s >= t) - 1;
      while (i >= 0 && isCut(W[i])) i--;
      return i >= 0 ? Math.round((t - W[i].e) * 1000) : null;
    }
    let j = lowerBound(W, (w) => w.e > t);
    while (j < W.length && isCut(W[j])) j++;
    return j < W.length ? Math.round((W[j].s - t) * 1000) : null;
  }
  cutNear(t, tol = 0.5) {
    let best = null, bd = tol;
    for (const c of this.edit.cuts) { const d = t < c.a ? c.a - t : t > c.b ? t - c.b : 0; if (d <= bd) { bd = d; best = c; } }
    return best;
  }
  cutBetween(rawA, rawB) {
    let best = null, bo = 0;
    for (const c of this.edit.cuts) { const o = Math.min(rawB, c.b) - Math.max(rawA, c.a); if (c.a <= rawA + 0.02 && c.b >= rawB - 0.02 && o >= bo) { bo = o; best = c; } }
    return best;
  }
  pieceAt(raw) { return pieceAround(this.edit, raw, this.duration); }
  listenedMerged() { return this.rec ? this.rec.listenedMerged() : []; }
  rawNow() { return this.engine.rawNow(); }
  thumbsKeep(r0, r1) { for (const c of this.cams) this.thumbs.get(c.id)?.keepOnly(r0 - c.offset, r1 - c.offset); }

  /** after any edit change */
  changed({ render = false, light = false, quiet = false } = {}) {
    this.ver++;
    this.map = this.edit.cuts.length ? new TimeMap(keepSegments(this.edit.cuts, this.duration)) : TimeMap.identity(this.duration);
    if (!light) this.engine.setPlan({ segments: this.map.segs, mutes: this.edit.mutes });
    else this.engine.mutes = this.edit.mutes;
    this.wordStates = wordCutStates(this.words(), this.edit.cuts);
    if (render) this.transcript.render(); else this.transcript.refreshStates();
    if (!light) {
      this.transcript.updateSugBadge(); this.captions.rebuild(); this.refine.refresh();
      if (!this.transcript.editing) this.transcript.pop.classList.add("hidden");
    }
    this.timeline.requestDraw();
    this.updateTop();
    if (!quiet && !light) this.save();
  }

  // ================================================================ logging

  log(k, data = {}) { return this.rec?.add(k, data); }
  logUi(k, data = {}) { return this.rec?.add(k, { ...data, ui: 1 }); }

  logCut(r, ctl, extra = {}) {
    const c = r.cut;
    this.log("cut", {
      id: c.id, a: c.a, b: c.b, len: c.b - c.a, via: c.via, ctl, src: c.src, sid: c.sid, reason: c.reason, xf: c.xf,
      merged: r.merged.map((x) => ({ id: x.id, a: x.a, b: x.b, via: x.via })),
      words: this.wordsText(c.a, c.b, 0.5), before: this.ctxText(c.a, -6), after: this.ctxText(c.b, 6),
      wt: this.timingSrc(c.a, c.b), nearA: this.nearWord("a", c.a), nearB: this.nearWord("b", c.b), tr: this.activeT, ...extra,
    });
  }

  // ================================================================ selection / seeking

  setSel(sel) {
    this.sel = sel && sel.b > sel.a - 1e-9 ? sel : null;
    if (!this.sel || !this.sel.words) { this.transcript.setSelection(null); this.transcript.softSelect(this.sel ? this.sel.a : null, this.sel ? this.sel.b : null); }
    this.updateSelInfo();
    this.timeline.requestDraw();
  }

  selectWords(t, i0, i1, via, quiet = false) {
    if (t !== this.activeT) return;
    const W = this.words();
    if (!W[i0] || !W[i1]) return;
    this.sel = { a: W[i0].s, b: W[i1].e, words: { t, i0, i1 }, src: via };
    this.transcript.softSelect(null);
    this.transcript.setSelection(i0, i1);
    this.updateSelInfo();
    this.timeline.requestDraw();
    if (!quiet) this.log("sel", { a: this.sel.a, b: this.sel.b, src: via, i0, i1, words: W.slice(i0, i1 + 1).map((w) => w.w).join(" ").slice(0, 200) });
  }

  selectionDone(src) {
    const s = this.sel;
    if (!s) return;
    this.log("sel", { a: s.a, b: s.b, len: s.b - s.a, src, lane: s.lane || null, i0: s.words?.i0, i1: s.words?.i1, words: this.wordsText(s.a, s.b, 0.5).slice(0, 200) });
  }

  updateSelInfo() {
    const s = this.sel;
    if (!this.timeline) return;
    this.updateCamBar();
    if (!s) { this.timeline.selInfo.textContent = ""; return; }
    const n = s.words ? s.words.i1 - s.words.i0 + 1 : wordsInRange(this.words(), s.a, s.b, 0.5).length;
    this.timeline.selInfo.textContent = `Selected ${fmtDur(s.b - s.a)}${n ? ` · ${n} word${n > 1 ? "s" : ""}` : ""}`;
  }

  seek(raw, via = "?") {
    raw = clamp(raw, 0, this.duration);
    const from = this.engine.rawNow();
    this.engine.seek(raw);
    this.logSeek(from, raw, via);
  }
  logSeek = (() => {
    let pend = null;
    const flush = debounce(() => { if (pend) { this.logUi("seek", pend); pend = null; } }, 500);
    return (from, to, via) => { pend = pend && pend.via === via ? { ...pend, to } : (pend && this.logUi("seek", pend), { from, to, via }); flush(); };
  })();

  scrubTo(raw) {
    if (this.engine.playing && !this.engine.preview) this.engine.seek(raw);
    else { this.engine.seek(raw); this.engine.scrub(raw); }
  }
  scrubDone(from) { this.logUi("scrub", { from, to: this.engine.rawNow() }); }

  jump(d, via) { this.seek(this.engine.rawNow() + d, via); }

  togglePlay(ctl = "?") {
    const E = this.engine;
    if (E.playing) {
      E.pause();
      this.log("pause", { at: E.rawNow(), ctl });
    } else {
      let from = E.rawNow();
      if (E.mode === "edit" && from >= (this.map.segs[this.map.segs.length - 1]?.[1] ?? this.duration) - 0.05) from = 0;
      else if (from >= this.duration - 0.05) from = 0;
      E.play(from);
      this.log("play", { from, mode: E.mode, rate: E.rate, ctl });
    }
  }

  playPieces(pieces, { tag = "preview", loop = false } = {}) {
    pieces = pieces.map(([a, b]) => [clamp(a, 0, this.duration), clamp(b, 0, this.duration)]).filter(([a, b]) => b - a > 0.01);
    if (!pieces.length) return;
    this.engine.play(pieces[0][0], { pieces, tag, loop });
    this.log("play", { tag, pieces, loop: loop || undefined });
  }

  setMode(mode, ctl) {
    if (this.engine.mode === mode) return;
    this.engine.setPlan({ mode });
    this.log("mode", { mode, ctl });
    this.updateTransport();
  }

  // ================================================================ undo

  undo() {
    const label = this.history.undo();
    if (label === null) { toast("Nothing to undo."); return; }
    this.log("undo", { label });
    toast(`Undid: ${label}`, { ms: 1600, key: "undo" });
  }
  redo() {
    const label = this.history.redo();
    if (label === null) { toast("Nothing to redo."); return; }
    this.log("redo", { label });
    toast(`Redid: ${label}`, { ms: 1600, key: "undo" });
  }

  // ================================================================ commands (every change: history + log)

  commands() {
    const A = this;
    const pads = () => ({ padBefore: A.settings.padBefore, padAfter: A.settings.padAfter, duration: A.duration });
    const bigOk = async (len) => {
      if (len <= A.settings.longCut) return true;
      const ok = await dialog({ title: `Cut ${fmtDur(len)}?`, body: h("p", "That's a big piece. Sure?"), buttons: [{ label: "Cancel", value: false }, { label: "Cut it", value: true, primary: true, danger: true }] });
      A.log("confirm-big-cut", { len, ok: !!ok });
      return !!ok;
    };
    const restoreWordsRange = (t, i0, i1) => {
      const W = A.wordsOf(t), st = t === A.activeT ? A.wordStates : wordCutStates(W, A.edit.cuts);
      const prev = W[i0 - 1], next = W[i1 + 1];
      const a = prev ? (st[i0 - 1] === 1 ? (prev.e + W[i0].s) / 2 : prev.e) : 0;
      const b = next ? (st[i1 + 1] === 1 ? (W[i1].e + next.s) / 2 : next.s) : A.duration;
      return [a, b];
    };
    const logRestore = (r, a, b, ctl, via) => A.log("restore", {
      a, b, via, ctl, words: A.wordsText(a, b, 0.5),
      removed: r.removed.map((c) => ({ id: c.id, a: c.a, b: c.b, via: c.via, age: Math.round((Date.now() - (c.at || Date.now())) / 1000), n: c.n || 0 })),
      trimmed: r.trimmed, split: r.split,
    });

    return {
      cutSelection: async (ctl) => {
        const s = A.sel;
        if (!s || s.b - s.a < 0.004) { toast("Select something first: drag across words in the transcript, or across the timeline."); return; }
        if (s.words && s.words.t === A.activeT) return A.cmd.cutWords(s.words.t, s.words.i0, s.words.i1, ctl);
        if (s.cut) { toast("That part is already cut."); return; }
        if (!(await bigOk(s.b - s.a))) return;
        const via = s.src === "timeline-piece" ? "piece" : s.pause !== undefined ? "pause" : s.src?.startsWith("transcript") ? "text" : "timeline";
        A.history.push(via === "piece" ? "Cut the piece" : "Cut");
        const r = addCut(A.edit, s.a, s.b, { via, xf: A.settings.xf }, A.duration);
        if (!r) { A.history.cancel(); return; }
        // the two splits did their job: they are the edges of the cut now
        if (via === "piece") A.edit.splits = A.edit.splits.filter((x) => Math.abs(x - s.a) > 0.02 && Math.abs(x - s.b) > 0.02);
        A.logCut(r, ctl, { selSrc: s.src, lane: s.lane || null });
        A.setSel(null);
        A.changed();
      },

      cutWords: async (t, i0, i1, ctl) => {
        const W = A.wordsOf(t);
        if (!W[i0] || !W[i1]) return;
        const [a, b] = textCutRange(W, i0, i1, pads());
        if (!(await bigOk(b - a))) return;
        A.history.push(i1 > i0 ? `Cut ${i1 - i0 + 1} words` : `Cut “${W[i0].w}”`);
        const r = addCut(A.edit, a, b, { via: "text", src: { t, i0, i1 }, xf: A.settings.xf }, A.duration);
        if (!r) { A.history.cancel(); return; }
        A.logCut(r, ctl, { i0, i1, sel: W.slice(i0, i1 + 1).map((w) => w.w).join(" "), pad: [A.settings.padBefore, A.settings.padAfter], wordEdges: [W[i0].s, W[i1].e] });
        A.sel = null;
        A.transcript.setSelection(null);
        A.updateSelInfo();
        A.changed();
      },

      restoreSelection: (ctl) => {
        const s = A.sel;
        if (!s) { toast("Select the part to bring back first."); return; }
        if (s.words && s.words.t === A.activeT) return A.cmd.restoreWords(s.words.t, s.words.i0, s.words.i1, ctl);
        if (s.cut) return A.cmd.removeCut(s.cut, ctl);
        A.history.push("Bring back");
        const r = restoreRange(A.edit, s.a, s.b);
        if (!r.removed.length && !r.trimmed.length && !r.split.length) { A.history.cancel(); toast("Nothing is cut there."); return; }
        logRestore(r, s.a, s.b, ctl, "timeline");
        A.changed();
      },

      restoreWords: (t, i0, i1, ctl) => {
        const [a, b] = restoreWordsRange(t, i0, i1);
        A.history.push("Bring back words");
        const r = restoreRange(A.edit, a, b);
        if (!r.removed.length && !r.trimmed.length && !r.split.length) { A.history.cancel(); toast("Those words aren't cut."); return; }
        logRestore(r, a, b, ctl, "text");
        A.changed();
      },

      removeCut: (id, ctl) => {
        A.history.push("Remove a cut");
        const c = removeCut(A.edit, id);
        if (!c) { A.history.cancel(); return; }
        A.log("uncut", { id, a: c.a, b: c.b, via: c.via, ctl, age: Math.round((Date.now() - (c.at || Date.now())) / 1000), n: c.n || 0, auto: c.auto, words: A.wordsText(c.a, c.b, 0.5) });
        if (A.sel?.cut === id) A.sel = null;
        A.changed();
      },

      cutEdgeLive: (id, edge, t) => { setCutEdge(A.edit, id, edge, t, A.duration); A.changed({ light: true }); },
      cutEdgeDone: (id, edge, from, ctl) => {
        const c = A.edit.cuts.find((x) => x.id === id);
        if (!c || Math.abs(c[edge] - from) < 1e-6) { A.history.cancel(); A.changed({ quiet: true }); return; }
        A.log("cut-edge", { id, edge, from, to: c[edge], d: Math.round((c[edge] - from) * 1000), ctl, auto: c.auto?.[edge], n: c.n, near: A.nearWord(edge, c[edge]), len: c.b - c.a });
        A.changed();
      },
      cutEdgeSet: (id, edge, t, ctl) => {
        const c = A.edit.cuts.find((x) => x.id === id);
        if (!c) return null;
        A.history.push("Move a cut edge");
        const r = setCutEdge(A.edit, id, edge, t, A.duration);
        if (!r || Math.abs(r.to - r.from) < 1e-6) { A.history.cancel(); return r; }
        A.log("cut-edge", { id, edge, from: r.from, to: r.to, d: Math.round((r.to - r.from) * 1000), ctl, auto: c.auto?.[edge], n: c.n, near: A.nearWord(edge, r.to), len: c.b - c.a });
        A.changed();
        return r;
      },
      setXf: (id, ms_, ctl) => {
        const c = A.edit.cuts.find((x) => x.id === id);
        if (!c) return;
        A.history.push("Change a crossfade");
        const from = c.xf ?? A.settings.xf;
        c.xf = ms_;
        A.log("xf", { id, from, to: ms_, ctl });
        A.changed();
      },
      resetCutEdges: (id, ctl) => {
        const c = A.edit.cuts.find((x) => x.id === id);
        if (!c?.auto) return;
        A.history.push("Reset a cut");
        const from = { a: c.a, b: c.b };
        c.a = c.auto.a; c.b = c.auto.b;
        A.edit.cuts.sort((p, q) => p.a - q.a);
        A.log("cut-reset", { id, from, to: { a: c.a, b: c.b }, ctl });
        A.changed();
      },

      muteSelection: (trackId, ctl) => {
        const s = A.sel;
        if (!s || s.b - s.a < 0.004) { toast("Select a part first (drag on the timeline), then mute one mic in it."); return; }
        const tid = trackId || A.mics.find((m) => m.id === s.lane)?.id || (A.mics.length === 1 ? A.mics[0].id : null);
        if (!tid) {
          const btn = [...A.timeline.toolbar.querySelectorAll(".tool")].find((b) => b.textContent.includes("Mute")) || document.body;
          menu(btn, [{ header: "Mute which mic here?" }, ...A.mics.map((m) => ({ label: `${m.label}'s mic`, run: () => A.cmd.muteSelection(m.id, ctl) }))]);
          return;
        }
        const m = A.mics.find((x) => x.id === tid);
        A.history.push(`Mute ${m.label}'s mic`);
        const r = addMute(A.edit, tid, s.a, s.b, { via: ctl });
        if (!r) { A.history.cancel(); return; }
        A.log("mute", { id: r.mute.id, track: tid, label: m.label, a: r.mute.a, b: r.mute.b, len: r.mute.b - r.mute.a, ctl, merged: r.merged.map((x) => x.id), words: A.wordsText(r.mute.a, r.mute.b, 0.3, m.pi), others: A.wordsText(r.mute.a, r.mute.b, 0.3) });
        A.changed();
      },
      removeMute: (id, ctl) => {
        const m = A.edit.mutes.find((x) => x.id === id);
        if (!m) return;
        A.history.push("Unmute");
        A.edit.mutes = A.edit.mutes.filter((x) => x !== m);
        A.log("unmute", { id, track: m.track, a: m.a, b: m.b, ctl, age: Math.round((Date.now() - (m.at || Date.now())) / 1000) });
        A.changed();
      },
      muteEdgeLive: (id, edge, t) => { setMuteEdge(A.edit, id, edge, t); A.changed({ light: true }); },
      muteEdgeDone: (id, edge, from) => {
        const m = A.edit.mutes.find((x) => x.id === id);
        if (!m || Math.abs(m[edge] - from) < 1e-6) { A.history.cancel(); A.changed({ quiet: true }); return; }
        A.log("mute-edge", { id, edge, from, to: m[edge], d: Math.round((m[edge] - from) * 1000), track: m.track });
        A.changed();
      },

      split: (ctl) => {
        const t = A.engine.rawNow();
        A.history.push("Split");
        const on = toggleSplit(A.edit, t);
        A.log("split", { at: t, on, ctl });
        if (on && A.edit.splits.length === 1) toast("Split made. Split again on the other side of what you don't want, click the piece in between, then press Delete.", { ms: 6000, key: "split" });
        else if (!on) toast("Split removed.", { ms: 1500, key: "split" });
        A.changed();
      },

      refineNearest: (ctl) => {
        if (!A.edit.cuts.length) { toast("No cuts yet. Cut something first, then fine-tune it."); return; }
        const t = A.engine.rawNow();
        const c = (A.sel?.cut && A.edit.cuts.find((x) => x.id === A.sel.cut)) || A.cutNear(t, 3) || A.edit.cuts.find((x) => x.a >= t) || A.edit.cuts[A.edit.cuts.length - 1];
        A.openRefine(c.id, ctl);
      },

      addNote: async (ctl, at) => {
        const t = at ?? A.engine.rawNow();
        const text = await prompt(`Note at ${fmtTime(t, { dec: 1 })}`, { multiline: true, help: "Anything worth knowing: why you cut or kept something, a sound problem, a question…" });
        if (!text || !text.trim()) return;
        A.history.push("Add a note");
        const n = addNote(A.edit, t, text.trim());
        A.log("note", { id: n.id, at: t, text: n.text, ctl, ctx: A.ctxText(t, -5) + " | " + A.ctxText(t, 5) });
        A.changed();
      },

      trackToggle: (t, what) => {
        t[what] = !t[what];
        A.engine.applyGains();
        A.log("mic-" + what, { track: t.id, label: t.label, on: t[what] });
        A.timeline.requestDraw();
        A.save();
      },
      // the slider is the person's own adjustment, on top of the automatic volume
      trackGain: (t, db, final) => {
        t.trimDb = db;
        t.gainDb = (t.autoDb || 0) + db;
        A.engine.applyGains();
        if (final) { A.log("gain", { track: t.id, label: t.label, db, auto: t.autoDb || 0, total: t.gainDb }); A.save(); }
      },
      // move a recording in time by hand. A take's sound and the video recorded with it move together (a video's own
      // sound and its picture always do); "camera" moves only the picture, to put it in step with the sound
      nudgeTrack: (t, part) => {
        const p = part || t.parts[0];
        const tk = A.takeName(p.file);
        const what = tk ? `${t.label}'s ${tk}` : p.fromVideo ? `${t.label}'s video` : A.partners.get(p.file) ? `${t.label}'s recording` : `${t.label}'s mic`;
        return A.cmd.nudgeFile(p.file, what, A.offsetOf(p.file), t.id, { take: true });
      },
      nudgeCam: (c) => { const tk = A.takeName(c.file); return A.cmd.nudgeFile(c.file, `${c.label}'s camera${tk ? ` (${tk})` : ""}`, c.offset || 0, c.id); },
      nudgeFile: async (file, what, cur, id, { take = false } = {}) => {
        // far into the episode (a later take), the place reads better as a time
        const far = Math.abs(cur) >= 60;
        const v = await prompt(`Move ${what} in time`, {
          value: far ? fmtTime(cur, { dec: 3 }) : String(Math.round(cur * 1000)),
          help: far ? "Where it starts in the episode: a time (like 22:42.9), seconds (“1362.9 s”) or milliseconds. Later is a bigger number."
            : "In milliseconds (or add “s” for seconds, or a time like 1:30). A positive number makes it play later, a negative one earlier. Tip: right-click a camera’s lane to line it up with the sound automatically.",
        });
        if (v === null) return;
        const to = parseShift(v);
        if (to === null || Math.abs(to) > 6 * 3600) { toast("Type a number of milliseconds, like 250 or -1200 (or seconds, like 1.5 s, or a time, like 22:42.9)."); return; }
        A.log("offset", { id, file: file.name, what, from: cur, to, ctl: "menu", take });
        if (take) A.moveTake(file, to); else A.setFileOffset(file, to);
        toast(Math.abs(to - cur) < 0.0005 ? "Nothing changed." : `Moved ${what} ${fmtShift(to - cur)} ${to > cur ? "later" : "earlier"}.`, { ms: 3000 });
      },

      playSelection: () => {
        const s = A.sel;
        if (!s) { toast("Select something first."); return; }
        const c = s.cut && A.edit.cuts.find((x) => x.id === s.cut);
        if (c) A.playPieces([[c.a - 2, c.a], [c.b, c.b + 1.5]], { tag: "sel-cut" });
        else A.playPieces([[s.a, s.b]], { tag: "sel" });
      },
      playWords: (t, i0, i1) => { const W = A.wordsOf(t); A.playPieces([[W[i0].s - 0.4, W[i1].e + 0.4]], { tag: "words" }); },
      playAround: (a, b) => A.playPieces([[a - 1.5, b + 1.0]], { tag: "around" }),

      setCam: (cam, ctl) => {
        const s = A.sel;
        if (!s || s.b - s.a < 0.05) { toast("Select a part first (drag across the timeline or the words)."); return; }
        A.history.push(cam === "default" ? "Camera back to the whole-video setting" : "Choose a camera");
        setCam(A.edit, s.a, s.b, cam);
        A.log("cam", { a: s.a, b: s.b, cam, label: ["both", "auto", "default"].includes(cam) ? cam : A.cams.find((c) => c.id === cam)?.label, ctl, auto: A.camPlan ? A.camPlan.filter((p) => p.b > s.a && p.a < s.b).map((p) => p.cam) : null });
        A.changed();
      },
      setCamMode: (mode, ctl) => {
        const from = A.edit.camMode || "auto";
        if (from === mode) return;
        A.history.push("Camera for the whole video");
        A.edit.camMode = mode;
        A.log("cam-mode", { from, to: mode, label: mode === "both" || mode === "auto" ? mode : A.cams.find((c) => c.id === mode)?.label, ctl });
        A.changed();
      },

      fixWords: async (t, i0, i1, ctl) => {
        if (t !== A.activeT) return;
        const W = A.words();
        for (const f of A.edit.fixes) if (f.t === t && f.i0 <= i1 && f.i1 >= i0) { i0 = Math.min(i0, f.i0); i1 = Math.max(i1, f.i1); }
        if (i1 - i0 > 12) { toast("Pick a few words to fix (up to 12)."); return; }
        const fx = A.fixMap();
        const cur = [];
        for (let i = i0; i <= i1; i++) { const f = fx.get(i); if (f) { cur.push(f.to); i = f.i1; } else cur.push(W[i].w); }
        const current = cur.join(" ");
        const orig = W.slice(i0, i1 + 1).map((w) => w.w);
        const keys = orig.map(normWord);
        // a fix made with "fix all" is one family: editing any member offers to change all of them again
        const touching = A.edit.fixes.filter((f) => f.t === t && f.i0 <= i1 && f.i1 >= i0);
        const roots = new Set(touching.map((f) => f.of || f.id));
        const family = A.edit.fixes.filter((f) => f.t === t && roots.has(f.of || f.id) && !touching.includes(f));
        const others = [];
        for (let i = 0; i + orig.length <= W.length; i++) {
          if (i + orig.length - 1 >= i0 && i <= i1) continue;
          let ok = true;
          for (let k = 0; k < orig.length; k++) if (normWord(W[i + k].w) !== keys[k]) { ok = false; break; }
          if (ok && !A.edit.fixes.some((f) => f.t === t && !family.includes(f) && f.i0 <= i + orig.length - 1 && f.i1 >= i)) others.push(i);
        }
        A.transcript.scrollToWord(i0);
        A.log("fix-open", { tr: t, i0, i1, ctl, text: current, copies: others.length, family: family.length, ui: 1 });
        const origCore = orig.map((w) => splitPunct(w)[1]).join(" ");
        const res = await A.transcript.editWords(i0, i1, current, others.length, { allDefault: family.length > 0, what: origCore });
        if (!res) { A.logUi("fix-cancel", { tr: t, i0, i1 }); return; }
        const to = res.text.replace(/\s+/g, " ").trim();
        if (to === current && !(res.all && family.length < others.length)) return;
        A.history.push(`Fix “${current}”`);
        for (const f of touching) removeFix(A.edit, f.id);
        if (res.all) for (const f of family) removeFix(A.edit, f.id);
        const from = orig.join(" ");
        let n = 0;
        if (to && to !== from) {
          const r = addFix(A.edit, { t, i0, i1, from, to, s: W[i0].s, via: ctl, all: res.all || undefined });
          n = 1;
          // copies get the new word but keep their OWN punctuation ("Rivera." -> "Riviera." must not turn a mid-sentence
          // "Rivera" into "Riviera.")
          const core = splitPunct(to)[1];
          if (res.all && core) for (const i of others) {
            const was = W.slice(i, i + orig.length).map((w) => w.w).join(" ");
            const [lead, , trail] = splitPunct(was);
            const now = lead + core + trail;
            if (now === was) continue;
            addFix(A.edit, { t, i0: i, i1: i + orig.length - 1, from: was, to: now, s: W[i].s, via: "fix-all", of: r.fix.id }); n++;
          }
        }
        A.log("fix", { tr: t, i0, i1, from, prev: current, to: to || from, removed: !to || to === from, all: !!res.all, n, dropped: res.all ? family.length : 0, ws: W[i0].s, before: A.ctxText(W[i0].s, -6), after: A.ctxText(W[i1].e, 6) });
        A.changed({ render: true });
      },

      shortenPause: (i, ctl) => {
        const W = A.words();
        const r0 = pauseCutRange(W, i, A.settings.pauseKeep);
        if (!r0) { toast("That pause is already short."); return; }
        A.history.push("Shorten a pause");
        const r = addCut(A.edit, r0[0], r0[1], { via: "pause", src: { t: A.activeT, i0: i, i1: i + 1 }, xf: A.settings.xf }, A.duration);
        if (!r) { A.history.cancel(); return; }
        A.logCut(r, ctl, { gap: W[i + 1].s - W[i].e, keep: A.settings.pauseKeep });
        A.setSel(null);
        A.changed();
      },

      decideSugg: (s, d, ctl, { bulk = false } = {}) => {
        const W = A.words();
        const prev = A.suggCut(s) ? "cut" : A.edit.sugg[s.sid]?.d || "open";
        if (prev === d || (d === "reopen" && prev === "open")) return;
        if (!bulk) A.history.push(d === "cut" ? `Cut ${REASON_LABEL[s.reason] || s.reason}` : d === "keep" ? "Keep a suggestion" : "Undecide a suggestion");
        let cutId = null;
        if (d === "cut" && !A.suggCut(s)) {
          const rng = s.reason === "pause" ? pauseCutRange(W, s.i0, A.settings.pauseKeep) || [s.a, s.b] : textCutRange(W, s.i0, s.i1, pads());
          const r = addCut(A.edit, rng[0], rng[1], { via: bulk ? "bulk" : "suggest", sid: s.sid, reason: s.reason, src: { t: A.activeT, i0: s.i0, i1: s.i1 }, xf: A.settings.xf }, A.duration);
          cutId = r?.cut.id || null;
          if (r) A.wordStates = wordCutStates(W, A.edit.cuts);
        } else if ((d === "keep" || d === "reopen") && prev === "cut") {
          const [a, b] = s.reason === "pause" ? [s.a, s.b] : restoreWordsRange(A.activeT, s.i0, s.i1);
          restoreRange(A.edit, a, b);
          A.wordStates = wordCutStates(W, A.edit.cuts);
        }
        if (d === "reopen") delete A.edit.sugg[s.sid];
        else A.edit.sugg[s.sid] = { d, at: Date.now(), via: ctl };
        A.log("sugg", { sid: s.sid, reason: s.reason, d, prev, ctl, cut: cutId, a: s.a, b: s.b, prior: s.prior, gap: s.gap,
          words: s.reason === "pause" ? null : W.slice(s.i0, s.i1 + 1).map((w) => w.w).join(" "), before: A.ctxText(s.a, -6), after: A.ctxText(s.b, 6), spk: W[s.i0]?.spk });
        if (!bulk) A.changed();
      },
      bulkSugg: (list, d) => {
        const todo = list.filter((s) => !A.edit.sugg[s.sid] && !A.suggCut(s));
        if (!todo.length) return;
        A.history.push(`Cut all ${todo.length} um/uh`);
        for (const s of todo) A.cmd.decideSugg(s, d, "bulk", { bulk: true });
        A.changed();
        const u = A.keymap.label("undo");
        toast(`Cut ${todo.length} um/uh.${u ? ` Too many? ${u} undoes it.` : ""}`, { ms: 6000, key: "undo", action: { label: "Undo", run: () => A.undo() } });
      },
    };
  }

  openRefine(id, via) {
    if (!this.refine) return;
    const c = this.edit.cuts.find((x) => x.id === id);
    if (!c) return;
    this.sel = { a: c.a, b: c.b, cut: c.id, src: "refine" };
    this.updateSelInfo();
    this.refine.open(id, via);
  }

  // ================================================================ local transcript

  transcriptBanner() {
    if (this.activeT !== "local") return null;
    const L = this.project.transcripts.local;
    const job = this.localJob;
    const mb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
    if (job?.running) {
      const ph = this.localPhase || {}, p = this.localProgress || {};
      let frac = null, text;
      if (ph.phase === "download" && ph.total) { frac = ph.loaded / ph.total; text = `Downloading the speech recognizer… ${mb(ph.loaded)} of ${mb(ph.total)}`; }
      else if (ph.phase === "loading" || ph.phase === "download") text = "Getting the speech recognizer ready…";
      else if (ph.phase === "downloaded") text = "Download complete. Starting…";
      else { frac = (p.done || L?.next || 0) / this.duration; text = this.localStatus || "Transcribing…"; }
      return h("div.tx-banner",
        h("div.tb-row", h("span.tb-text", text), h("button", { onclick: () => { job.stop(); this.log("local-stop", { at: L?.next }); } }, "Stop")),
        h("div.bar" + (frac === null ? ".busy" : ""), h("div.fill", { style: { width: frac === null ? "" : `${(Math.min(1, frac) * 100).toFixed(1)}%` } })));
    }
    if (L && !L.done) {
      return h("div.tx-banner",
        h("div.tb-row", h("span.tb-text", `Transcribed up to ${fmtTime(L.next || 0, { dec: 0 })} of ${fmtTime(this.duration, { dec: 0 })}.`),
          h("button.primary", { onclick: () => this.startLocal({ model: L.model, language: languageOf(L), gpu: L.device === "webgpu", resume: true }) }, "Continue"),
          h("button", { title: "Choose the language and the quality again", onclick: () => this.redoLocal() }, "Start over…")));
    }
    if (L?.words?.length) {
      const lang = languageOf(L);
      return h("div.tx-made", h("span", lang && lang !== AUTO ? `Made by this app, in ${languageName(lang)}.` : "Made by this app."),
        h("button.link", { title: "Wrong language, or too many mistakes? Choose again.", onclick: () => this.redoLocal() }, "Make it again…"));
    }
    return null;
  }

  /** the choices for the automatic transcript: language, quality, graphics card -> {els, value()} */
  localChoices() {
    const L = this.project.transcripts.local;
    let language = languageOf(L) || localStorage.getItem("psl.language") || "en";
    const langs = languageChoices();
    if (!langs.some((l) => l.code === language)) language = "en";
    let model = modelsFor(language).find((m) => m.id === L?.model)?.id || defaultModel(language).id;
    const gpuOk = "gpu" in navigator;
    const gpu = h("input", { type: "checkbox", checked: gpuOk && L?.device === "webgpu", disabled: !gpuOk, onchange: () => draw() });
    const cards = h("div.choices");
    const draw = () => {
      const list = modelsFor(language);
      if (!list.some((m) => m.id === model)) model = defaultModel(language).id;
      cards.replaceChildren(...list.map((m) => h("label.choice" + (m.id === model ? ".on" : ""),
        h("input", { type: "radio", name: "lm", value: m.id, checked: m.id === model, onchange: () => { model = m.id; draw(); cards.querySelector("input:checked").focus(); } }),
        h("div", h("b", m.label), h("div.dim.small", [`${m.mb[gpu.checked ? 1 : 0]} MB download`, m.note].filter(Boolean).join(" · "))))));
    };
    const pick = h("select", { "aria-label": "Language spoken in the recording", onchange: () => { language = pick.value; draw(); } },
      langs.map((l) => h("option", { value: l.code, selected: l.code === language }, l.label)));
    draw();
    return {
      els: [
        h("label.lang", h("span", "Language spoken in the recording"), pick),
        cards,
        h("label.check" + (gpuOk ? "" : ".disabled"), gpu, gpuOk ? " Use the graphics card (faster on most computers)" : " Graphics card: not available in this browser"),
      ],
      value: () => ({ language, model, gpu: gpu.checked }),
    };
  }

  localPanel() {
    const job = this.localJob;
    if (job?.running) return h("div.local-panel", this.transcriptBanner(), h("p.dim", "Words appear here as they're recognized. You can keep editing meanwhile; keep this tab open."));
    const ready = this.envCache && this.mics.length;
    const C = this.localChoices();
    return h("div.local-panel",
      h("h3", "Transcribe automatically"),
      h("p", "Turns the speech into text with the exact timing of every word, right here on this computer. Your recording never leaves your device."),
      h("p.dim", "The first time, the speech recognizer is downloaded and kept for next time. Long episodes take a while; you can keep editing meanwhile."),
      ...C.els,
      h("div.row", h("button.primary", { disabled: !ready, onclick: () => this.startLocal({ ...C.value(), resume: true }) }, "Start transcribing")),
      !ready ? h("p.dim", "Reading the sound first (see the timeline)…") : null);
  }

  /** the automatic transcript once more, with another language or quality */
  async redoLocal() {
    if (this.localJob?.running) return;
    const C = this.localChoices();
    const go = await dialog({
      title: "Make the automatic transcript again?",
      body: [h("p", "Your cuts stay. Spelling fixes and “Keep” decisions made in this transcript are dropped, because its words change."), ...C.els],
      buttons: [{ label: "Cancel", value: false }, { label: "Start transcribing", value: true, primary: true }],
    });
    if (go) this.startLocal({ ...C.value(), resume: false });
  }

  async startLocal({ model, gpu = false, language = AUTO, resume = false }) {
    if (this.localJob?.running) return;
    if (!this.envCache) { toast("Wait a moment until the sound is read."); return; }
    try { localStorage.setItem("psl.language", language); } catch { /* storage off */ }
    const T = this.project.transcripts;
    // carries on only with the same recognizer and language. (A half-made one from an older version whose language isn't
    // known starts over: what it has so far was written as English, whatever was spoken.)
    const known = T.local?.language || (languageOf(T.local) === "en" ? "en" : null);
    if (!resume || !T.local || T.local.model !== model || known !== language) {
      if (T.local?.words?.length) {
        this.edit.fixes = this.edit.fixes.filter((f) => f.t !== "local");
        for (const sid of Object.keys(this.edit.sugg)) if (sid.startsWith("local:")) delete this.edit.sugg[sid];
      }
      T.local = { model, language, words: [], next: 0, done: false };
    }
    const st = T.local;
    // the voices are evened out first (as the automatic volume does), or a quiet mic is too faint to recognise
    const louds = this.mics.map((m) => (Number.isFinite(m.speechDb) ? m.speechDb : null));
    const top = Math.max(...louds.filter((x) => x !== null), -99);
    const gains = louds.map((L) => (L === null ? 1 : clamp(10 ** ((top - L) / 20), 1, 100)));
    const env = new Float32Array(this.envCache.envs[0].length);
    this.envCache.envs.forEach((e, k) => { for (let f = 0; f < env.length; f++) env[f] = Math.max(env[f], (e[f] || 0) * gains[k]); });
    const job = new LocalTranscriber({ mics: this.mics.map((m, k) => ({ src: m.src, offset: m.offset || 0, gain: gains[k] })), env, thr: speechThreshold(env), duration: this.duration });
    this.localJob = job;
    this.localProgress = { done: st.next };
    const t0 = performance.now(), from = st.next;
    this.log("local-start", { model, gpu, language, from });
    const rerender = throttle(() => { if (this.activeT === "local") { this.wordsChanged(); this.changed({ render: true, quiet: true }); } else this.transcript.renderTabs(); }, 2500);
    job.on("status", (s) => {
      this.localStatus = s.text;
      this.localPhase = s;
      if (s.phase === "downloaded" && s.ms > 1500) toast("Download complete. The speech recognizer is kept for next time.", { kind: "ok", ms: 4500 });
      this.updateBanner(); this.updateStatus();
    });
    job.on("note", (m) => toast(m, { ms: 6000 }));
    job.on("language", (l) => {
      this.log("local-language", l);
      toast(`The recording ${l.sure >= 0.6 ? "is" : "seems to be"} in ${languageName(l.language)}. If that's wrong, press Stop, then “Start over…” to choose it yourself.`, { ms: 7000 });
      this.save();
    });
    job.on("progress", (p) => {
      if (p.added?.length) this.localSpeakers(p.added);
      this.localProgress = p;
      const eta = Number.isFinite(p.eta) ? ` · about ${fmtWait(p.eta)} left` : "";
      this.localStatus = `Transcribing… ${Math.round((p.done / p.total) * 100)}%${eta}`;
      this.localPhase = { phase: "run" };
      this.updateBanner(); this.updateStatus();
      rerender();
      this.save();
    });
    job.on("finished", (r) => {
      this.localStatus = "";
      this.log("local-finished", { model, done: r.done, stopped: r.stopped, words: st.words.length, secs: Math.round((performance.now() - t0) / 1000), audio: st.next - from, device: st.device });
      if (r.done && T.uploaded?.words?.length && st.words.length) {
        const stt = alignToReference(T.uploaded.words, st.words);
        T.uploaded.fit = { ...(T.uploaded.fit || {}), how: "automatic transcript", aligned: Math.round(stt.ratio * 1000) / 1000, at: Date.now() };
        this.log("align", { matched: stt.matched, total: stt.total, ratio: stt.ratio, medShift: stt.medShift });
        toast(`Transcript finished. The imported transcript now uses its exact word timing (${Math.round(stt.ratio * 100)}% of the words matched).`, { ms: 6000 });
      } else if (r.done) toast("Transcript finished.", { ms: 3000 });
      this.wordsChanged();
      this.changed({ render: true });
      this.updateStatus();
    });
    job.on("failed", (e) => {
      this.localStatus = "";
      this.log("local-failed", { model, error: String(e?.message || e).slice(0, 300) });
      dialog({ title: "Couldn't make the transcript", body: [h("p", String(e?.message || e)), h("p.dim", "Check the internet connection (the speech recognizer is downloaded the first time), or try “Fast”.")] });
      this.changed({ render: true, quiet: true });
      this.updateStatus();
    });
    job.start({ model, gpu, language, state: st });
    if (this.activeT !== "local") this.setActiveTranscript("local", "local-start");
    else this.changed({ render: true, quiet: true });
  }

  updateBanner() {
    const b = this.transcript?.body.querySelector(".tx-banner");
    const nb = this.transcriptBanner();
    if (b && nb) b.replaceWith(nb);
    else if (!b && nb && this.activeT === "local") this.transcript.render();
  }

  setActiveTranscript(key, ctl = "tab") {
    if (key === this.activeT) return;
    this.activeT = key;
    this.sel = null;
    this.wordsChanged();
    this.log("tab", { tr: key, ctl });
    this.changed({ render: true, quiet: true });
    this.updateSelInfo();
    const wl = this.lanes?.find((l) => l.kind === "words");
    if (wl) { wl.sub = key === "local" ? "automatic" : "imported"; this.timeline.setLanes(this.lanes); }
    this.save();
  }

  /** a transcript file (subtitles, or text / JSON with times) added to an open project: it becomes the imported transcript */
  async importTranscript(file, ctl = "button") {
    let cues;
    try { cues = parseSubtitles(await file.text()); } catch { cues = []; }
    if (!cues.length) { toast(`“${file.name}” has no transcript this app can read: subtitles (.srt, .vtt, .sbv, .ass), or a transcript with times in it (.txt or .json).`, { kind: "error", ms: 6000 }); return; }
    const T = this.project.transcripts;
    if (T.uploaded?.words?.length) {
      const ok = await dialog({ title: "Replace the imported transcript?", body: h("p", `This project already has “${T.uploaded.name}”. Spelling fixes made in it are dropped; your cuts stay.`), buttons: [{ label: "Cancel", value: false }, { label: "Replace", value: true, primary: true }] });
      if (!ok) return;
    }
    this.edit.fixes = this.edit.fixes.filter((f) => f.t !== "uploaded");
    T.uploaded = { name: file.name, cues, words: cuesToWords(cues), fit: null };
    this.project.files.push({ name: file.name, size: file.size, lastModified: file.lastModified, kind: "subs", person: null, duration: null });
    this.log("import-transcript", { name: file.name, cues: cues.length, words: T.uploaded.words.length, ctl });
    this.activeT = "uploaded";
    this.onPeaksReady();
    this.wordsChanged();
    this.changed({ render: true });
    const wl = this.lanes?.find((l) => l.kind === "words");
    if (wl) { wl.sub = "imported"; this.timeline.setLanes(this.lanes); }
    toast(`Imported “${file.name}”: ${T.uploaded.words.length} words.`, { ms: 3500 });
  }

  pickTranscriptFile() {
    const inp = h("input", { type: "file", accept: ".srt,.vtt,.sbv,.ass,.ssa,.txt,.json,text/vtt,application/x-subrip" });
    inp.addEventListener("change", () => { if (inp.files[0]) this.importTranscript(inp.files[0]); });
    inp.click();
  }

  // ================================================================ UI

  buildUI() {
    // top bar
    this.projBtn = h("button.proj", { title: "Rename the project", onclick: () => this.renameProject() }, this.project.name);
    this.saveState = h("span.save-state", "");
    this.statusEl = h("span.status", "");
    this.statsEl = h("span.stats", "");
    this.undoBtn = h("button.icon.ghost", { "aria-label": "Undo", onclick: () => this.undo() }, icon("undo", 17));
    this.redoBtn = h("button.icon.ghost", { "aria-label": "Redo", onclick: () => this.redo() }, icon("redo", 17));
    this.exportBtn = h("button.primary.export-btn", { onclick: () => openExport(this) }, icon("upload", 15), h("span", "Export"));
    $("#top").replaceChildren(
      h("div.brand", { title: `${APP_NAME} ${APP_VERSION}` }, icon("logo", 18, "logo-ic"), h("span.brand-name", "Podcast Studio"), h("span.lite", "Lite")),
      h("span.top-sep"),
      this.projBtn, this.saveState, this.statusEl,
      h("div.spacer"),
      this.statsEl,
      h("div.top-grp", this.undoBtn, this.redoBtn),
      h("div.top-grp",
        h("button.icon.ghost", { title: "Settings", "aria-label": "Settings", onclick: (e) => this.settingsMenu(e.currentTarget) }, icon("gear", 17)),
        h("button.icon.ghost", { title: "Help", "aria-label": "Help", onclick: () => this.help() }, icon("help", 17)),
        h("button.icon.ghost", { title: "Close the project (it stays saved in this browser)", "aria-label": "Close the project", onclick: () => this.closeProject() }, icon("home", 17))),
      this.exportBtn);

    // transcript (left)
    const tx = $("#transcript");
    tx.replaceChildren();
    this.transcript = new TranscriptView(this, tx);

    // monitor, camera bar, transport (right)
    const mon = $("#monitor");
    mon.replaceChildren();
    this.monitor = new Monitor(mon, this.cams, { engine: this.engine, captionsEl: this.captions.el });
    this.buildCamBar();
    this.buildTransport();

    // timeline + fine-tune panel (bottom)
    const tl = $("#timeline");
    tl.replaceChildren();
    this.timeline = new Timeline(this, tl);
    const laneH = this.project.ui.laneH || {};
    this.lanes = [
      ...this.camGroups.map((g) => ({ id: g.id, kind: "cam", label: g.label, color: g.color, h: laneH[g.id] || 46, ref: g.cams[0], group: g })),
      { id: "words", kind: "words", label: "Words", h: laneH.words || 28, sub: this.activeT === "local" ? "automatic" : "imported" },
      // mic lanes share whatever height is left until someone drags one (then it keeps that height)
      ...this.mics.map((m) => ({ id: m.id, kind: "mic", label: m.label, color: m.color, h: laneH[m.id] || 92, auto: !laneH[m.id], ref: m })),
    ];
    this.timeline.setLanes(this.lanes);
    this.refine = new RefinePanel(this, $("#bottom"));

    this.engine.on("state", () => this.updateTransport());
    this.engine.on("ended", (e) => this.logUi("ended", { preview: e?.preview || null, at: this.engine.rawNow() }));
    this.engine.on("glitch", throttle((g) => this.logUi("glitch", g), 2000));
    this.engine.on("error", (e) => (e?.fileGone ? toast(e.message, { kind: "error", ms: 10000, key: "file-gone" }) : toast(`Playback problem: ${e?.message || e}`, { kind: "error", ms: 6000, key: "playback" })));
    this.setupSplitters();
    this.setupDrop();
    this.updateTips();
    this.updateTop();
    this.updateTransport();
  }

  async renameProject() {
    const n = await prompt("Project name", { value: this.project.name });
    if (!n || !n.trim() || n.trim() === this.project.name) return;
    this.log("rename", { from: this.project.name, to: n.trim() });
    this.project.name = n.trim();
    this.projBtn.textContent = n.trim();
    document.title = `${n.trim()} · ${APP_NAME}`;
    this.save();
  }

  /** tooltips that name a key follow the person's own shortcuts */
  updateTips() {
    const k = (id) => { const l = this.keymap.label(id); return l ? ` (${l})` : ""; };
    this.undoBtn.title = (this.history.canUndo ? `Undo: ${this.history.peekUndo()}` : "Undo") + k("undo");
    this.redoBtn.title = (this.history.canRedo ? `Redo: ${this.history.peekRedo()}` : "Redo") + k("redo");
    this.exportBtn.title = "Export the finished video, the audio, captions or text" + k("export");
    for (const el of document.querySelectorAll("[data-key]")) el.title = `${el.dataset.tip}${k(el.dataset.key)}`;
    this.transcript?.renderHint();
  }

  /** a button whose tooltip shows its (customisable) shortcut */
  keyBtn(cls, keyId, tip, onclick, ...kids) {
    return h("button" + cls, { "data-key": keyId, "data-tip": tip, "aria-label": tip, onclick }, ...kids);
  }

  buildCamBar() {
    const bar = $("#cambar");
    bar.replaceChildren();
    bar.classList.toggle("hidden", this.camGroups.length < 2);
    if (this.camGroups.length < 2) return;
    const opts = [["auto", "Auto", "Shows whoever is talking", "camAuto"], ["both", "Side by side", this.camGroups.length > 2 ? "All the cameras next to each other" : "Both cameras next to each other", "camBoth"],
      ...this.camGroups.map((g, k) => [g.id, g.label, `Only ${g.label}'s camera`, k < 4 ? `cam${k + 1}` : null])];
    this.camLabel = h("span.cb-label", "Camera");
    this.camSegs = h("div.segs.cb-segs", opts.map(([v, l, tip, key]) => key ? this.keyBtn(".seg", key, tip, () => this.chooseCam(v, "button"), l) : h("button.seg", { title: tip, "aria-label": tip, "data-cam": v, onclick: () => this.chooseCam(v, "button") }, l)));
    this.camNote = h("span.cb-note");
    bar.append(h("span.cb-ic", icon("camera", 15)), this.camLabel, this.camSegs, this.camNote);
    this.updateCamBar();
  }

  /** the camera buttons act on the selected part when something is selected, else on the whole video */
  chooseCam(v, ctl) {
    if (this.camGroups.length < 2) return;
    const s = this.sel;
    if (s && s.b - s.a > 0.05) this.cmd.setCam(v, ctl);
    else this.cmd.setCamMode(v, ctl);
  }

  updateCamBar() {
    if (!this.camSegs) return;
    const s = this.sel && this.sel.b - this.sel.a > 0.05 ? this.sel : null;
    let cur;
    if (s) {
      const o = camAt([], this.edit.cams, s.a + 0.001);
      cur = o.override ? o.cam : null;
      this.camLabel.textContent = "Camera for the selection";
      this.camNote.replaceChildren(...[h("span.dim", `${fmtTime(s.a, { dec: 1 })} – ${fmtTime(s.b, { dec: 1 })}`),
        this.edit.cams.some((c) => c.b > s.a && c.a < s.b) ? h("button.link", { onclick: () => this.cmd.setCam("default", "button") }, "Use the whole-video setting") : null].filter(Boolean));
    } else {
      cur = this.edit.camMode || "auto";
      this.camLabel.textContent = "Camera";
      const n = this.edit.cams.length;
      this.camNote.replaceChildren(h("span.dim", n ? `whole video · ${n} part${n > 1 ? "s" : ""} set by hand` : "whole video · select a part to change only that"));
    }
    for (const b of this.camSegs.children) b.classList.toggle("on", this.camValueOf(b) === cur);
  }
  camValueOf(btn) { const i = [...this.camSegs.children].indexOf(btn); return ["auto", "both", ...this.camGroups.map((g) => g.id)][i]; }

  buildTransport() {
    this.playBtn = this.keyBtn(".tbtn.play", "play", "Play / pause", () => this.togglePlay("button"), icon("play", 18));
    this.clockEl = h("div.clock", h("span.c-main", "0:00.0"), h("span.c-sub", ""));
    this.skipBtn = this.keyBtn(".pill", "skipCuts", "Skip cuts: on = hear the edit, off = hear everything, cuts included", () => this.setMode(this.engine.mode === "edit" ? "original" : "edit", "button"), h("span.pill-dot"), "Skip cuts");
    this.rateSel = h("select.rate", { title: "Playback speed", "aria-label": "Playback speed", onchange: () => { const r = parseFloat(this.rateSel.value); this.engine.setRate(r); this.log("rate", { rate: r }); } },
      [0.75, 1, 1.25, 1.5, 1.75, 2].map((r) => h("option", { value: r, selected: r === 1 }, `${r}×`)));
    this.ccBtn = this.keyBtn(".tbtn.cc" + (this.captions.style.on ? ".on" : ""), "captions", "Captions on / off", () => this.toggleCaptions("button"), "CC");
    const ccSet = h("button.tbtn", { title: "Caption style", "aria-label": "Caption style", onclick: (e) => { const pop = this.captions.settingsMenu(); const r = e.currentTarget.getBoundingClientRect(); this.popover(pop, r); } }, "Aa");
    $("#transport").replaceChildren(
      this.keyBtn(".tbtn.ghost", "prevCut", "Previous cut", () => this.gotoCut(-1, "button"), icon("prev", 15)),
      this.keyBtn(".tbtn.ghost", "back5", "Back 5 seconds", () => this.jump(-5, "button"), icon("back", 16)),
      this.playBtn,
      this.keyBtn(".tbtn.ghost", "fwd5", "Forward 5 seconds", () => this.jump(5, "button"), icon("fwd", 16)),
      this.keyBtn(".tbtn.ghost", "nextCut", "Next cut", () => this.gotoCut(1, "button"), icon("next", 15)),
      this.clockEl,
      h("div.spacer"),
      this.skipBtn, this.rateSel, h("span.t-sep"), this.ccBtn, ccSet);
  }

  popover(el, rect) {
    closeMenu();
    document.querySelector(".popover")?.remove();
    const pop = h("div.popover", el);
    document.body.append(pop);
    const r = pop.getBoundingClientRect();
    pop.style.left = clamp(rect.right - r.width, 8, innerWidth - r.width - 8) + "px";
    pop.style.top = (rect.top - r.height - 8 > 8 ? rect.top - r.height - 8 : Math.min(rect.bottom + 8, innerHeight - r.height - 8)) + "px";
    const off = (e) => { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener("pointerdown", off, true); } };
    setTimeout(() => document.addEventListener("pointerdown", off, true), 0);
  }

  toggleCaptions(ctl) {
    this.captions.setStyle({ on: !this.captions.style.on }, ctl);
    this.ccBtn.classList.toggle("on", this.captions.style.on);
  }

  gotoCut(d, ctl) {
    const cuts = this.edit.cuts;
    if (!cuts.length) { toast("No cuts yet."); return; }
    const t = this.engine.rawNow();
    const cur = this.sel?.cut ? cuts.findIndex((x) => x.id === this.sel.cut) : -1;
    let c;
    if (cur >= 0) c = cuts[(cur + d + cuts.length) % cuts.length];
    else if (d > 0) c = cuts.find((x) => x.a > t) || cuts[0];
    else c = [...cuts].reverse().find((x) => x.b < t) || cuts[cuts.length - 1];
    this.sel = { a: c.a, b: c.b, cut: c.id, src: "goto" };
    this.updateSelInfo();
    this.seek(Math.max(0, c.a - 2), ctl === "key" ? "key-cut" : "goto-cut");
    this.timeline.showRange(c.a - 3, c.b + 3);
    this.logUi("goto-cut", { id: c.id, d, ctl });
  }

  updateTop() {
    if (!this.statsEl) return;
    const n = this.edit.cuts.length;
    this.statsEl.replaceChildren(...(n
      ? [h("b", fmtTime(this.map.total, { dec: 0 })), h("span.dim", ` of ${fmtTime(this.duration, { dec: 0 })} · ${n} cut${n > 1 ? "s" : ""}`)]
      : [h("b", fmtTime(this.duration, { dec: 0 })), h("span.dim", " · no cuts yet")]));
    this.undoBtn.disabled = !this.history.canUndo;
    this.redoBtn.disabled = !this.history.canRedo;
    this.updateTips();
    this.updateCamBar();
  }

  updateStatus() {
    if (!this.statusEl) return;
    const reading = Object.entries(this.peaksProgress);
    let s = "";
    if (reading.length) s = `Reading the sound… ${Math.round((reading.reduce((x, [, p]) => x + p, 0) / reading.length) * 100)}%`;
    else if (this.syncStatus) s = this.syncStatus;
    else if (this.localJob?.running && this.localStatus) s = this.localStatus;
    this.statusEl.textContent = s;
  }

  updateTransport() {
    if (!this.playBtn) return;
    this.playBtn.replaceChildren(icon(this.engine.playing ? "pause" : "play", 18));
    this.playBtn.classList.toggle("on", this.engine.playing);
    this.skipBtn.classList.toggle("on", this.engine.mode === "edit");
  }

  setupSplitters() {
    const root = document.documentElement;
    const lw = parseFloat(localStorage.getItem("psl.leftW") || "0"), bh = parseFloat(localStorage.getItem("psl.bottomH") || "0");
    if (lw) root.style.setProperty("--left-w", lw + "px");
    if (bh) root.style.setProperty("--bottom-h", bh + "px");
    const drag = (el, fn, done) => {
      el.onpointerdown = (e) => {
        e.preventDefault(); el.setPointerCapture(e.pointerId); el.classList.add("on");
        const mv = (ev) => fn(ev);
        const up = () => { el.classList.remove("on"); el.removeEventListener("pointermove", mv); el.removeEventListener("pointerup", up); done(); };
        el.addEventListener("pointermove", mv); el.addEventListener("pointerup", up);
      };
    };
    drag($("#split-v"), (e) => { const w = clamp(e.clientX, 280, innerWidth - 360); root.style.setProperty("--left-w", w + "px"); this.splitW = w; },
      () => { localStorage.setItem("psl.leftW", this.splitW); this.logUi("split-panels", { leftW: this.splitW }); this.timeline.layout(); this.refine.draw(); });
    drag($("#split-h"), (e) => { const hh = clamp(innerHeight - e.clientY, 160, innerHeight - 280); root.style.setProperty("--bottom-h", hh + "px"); this.splitH = hh; },
      () => { localStorage.setItem("psl.bottomH", this.splitH); this.logUi("split-panels", { bottomH: this.splitH }); this.timeline.layout(); this.refine.draw(); });
  }

  laneResized(L) {
    (this.project.ui.laneH ||= {})[L.id] = L.h;
    this.logUi("lane-h", { lane: L.id, h: L.h });
    this.save();
  }

  // ================================================================ frame loop

  loop = () => {
    if (!this.project) return;
    const E = this.engine;
    const raw = E.rawNow(), playing = E.playing;
    const inCut = !!cutAt(this.edit, raw) && !(playing && E.mode === "edit" && !E.preview);
    this.monitor.frame(raw, playing, { camsAt: this.camsAt, inCut });
    this.captions.frame(raw);
    this.timeline.tick(playing);
    const W = this.words();
    if (W.length) { const i = lowerBound(W, (w) => w.e > raw); this.transcript.setCurrent(i < W.length && W[i].s <= raw + 0.04 ? i : -1); }
    if ((this._fr = (this._fr || 0) + 1) % 3 === 0) {
      const out = this.map.rawToOut(raw);
      const main = this.clockEl.firstChild, sub = this.clockEl.lastChild;
      if (E.mode === "edit") { main.textContent = `${fmtTime(out ?? this.map.rawToOutClamped(raw), { dec: 1 })} / ${fmtTime(this.map.total, { dec: 1 })}`; sub.textContent = `original ${fmtTime(raw, { dec: 1 })}`; }
      else { main.textContent = `${fmtTime(raw, { dec: 1 })} / ${fmtTime(this.duration, { dec: 1 })}`; sub.textContent = out === null ? "in a cut" : `edit ${fmtTime(out, { dec: 1 })}`; }
    }
    requestAnimationFrame(this.loop);
  };

  // ================================================================ listening (what was heard, for the project file)

  /** What's being heard, as exact intervals. Runs on a timer off the audio clock, not on animation frames, so it
   *  keeps counting in a background tab. A stretch is continuous play in one mode; when it ends it's split through
   *  the cut map into original-time and edited-time intervals (edited playback hops over cuts). */
  trackListening() {
    const E = this.engine, now = performance.now(), L = this._listen;
    if (!E.playing) { if (L) this.flushListen(); return; }
    const preview = !!E.preview;
    const mode = !preview && E.mode === "edit" ? "out" : "raw";
    const raw = E.rawNow();
    const pos = mode === "out" ? this.map.rawToOutClamped(raw) : raw;
    if (L && L.mode === mode && L.map === this.map && L.preview === preview && pos >= L.last - 0.05 &&
        pos - L.last <= ((now - L.wall) / 1000) * (E.rate || 1) * 1.3 + 0.08) {
      L.last = Math.max(L.last, pos); L.wall = now;
      if (L.last - L.start >= 2) { this.flushListen(); this._listen = { mode, map: this.map, preview, start: pos, last: pos, wall: now }; }
      return;
    }
    if (L) this.flushListen();
    this._listen = { mode, map: this.map, preview, start: pos, last: pos, wall: now };
  }

  flushListen() {
    const L = this._listen;
    this._listen = null;
    if (!L || L.last - L.start < 0.05) return;
    const raws = [], outs = [];
    if (L.mode === "out") {
      outs.push([L.start, L.last]);
      for (const p of L.map.piecesOut(L.start, L.last)) raws.push([p.rawA, p.rawB]);
    } else {
      raws.push([L.start, L.last]);
      if (!L.preview) for (const p of L.map.piecesOut(L.map.rawToOutClamped(L.start), L.map.rawToOutClamped(L.last))) outs.push([p.outA, p.outA + (p.rawB - p.rawA)]);
    }
    this.rec.addHeard(raws, outs);
  }

  // ================================================================ keyboard

  onKey(e) {
    if (!this.project || $("#editor").classList.contains("hidden")) return;
    if (document.querySelector(".modal-bg")) return;
    if (isTyping(e)) { if (e.key === "Escape") e.target.blur(); return; }
    const plain = !e.metaKey && !e.ctrlKey;
    if (plain && this.refine.isOpen && this.refine.onKey(e)) { e.preventDefault(); return; }
    if (plain && this.transcript.sugKey(e)) { e.preventDefault(); return; }
    const id = this.keymap.action(comboOf(e));
    const run = id && this.keyActions()[id];
    if (!run) return;
    e.preventDefault();
    run();
  }

  keyActions() {
    const step = (d) => { if (this.engine.playing) this.engine.pause(); this.jump(d, "key-step"); };
    const frame = () => 1 / (this.fps || 25);
    const cam = (k) => () => { const v = ["auto", "both", ...this.camGroups.map((g) => g.id)][k]; if (v && this.camGroups.length > 1) this.chooseCam(v, "key"); };
    return (this._ka ||= {
      play: () => this.togglePlay("key"),
      back5: () => this.jump(-5, "key"), fwd5: () => this.jump(5, "key"),
      stepBack: () => step(-frame()), stepFwd: () => step(frame()),
      back1: () => step(-1), fwd1: () => step(1),
      backFine: () => step(-0.01), fwdFine: () => step(0.01),
      prevCut: () => this.gotoCut(-1, "key"), nextCut: () => this.gotoCut(1, "key"),
      playSel: () => this.cmd.playSelection(),
      skipCuts: () => this.setMode(this.engine.mode === "edit" ? "original" : "edit", "key"),
      cut: () => this.cmd.cutSelection("key"),
      restore: () => this.cmd.restoreSelection("key"),
      markIn: () => { const t = this.engine.rawNow(); const b = this.sel && this.sel.b > t ? this.sel.b : t; this.setSel({ a: t, b, src: "key-i" }); },
      markOut: () => { const t = this.engine.rawNow(); const a = this.sel && this.sel.a < t ? this.sel.a : t; this.setSel({ a, b: t, src: "key-o" }); if (t > a) this.selectionDone("key-o"); },
      split: () => this.cmd.split("key"),
      fineTune: () => this.cmd.refineNearest("key"),
      muteMic: () => this.cmd.muteSelection(null, "key"),
      fix: () => { if (this.sel?.words) this.cmd.fixWords(this.sel.words.t, this.sel.words.i0, this.sel.words.i1, "key"); else toast("Select a word in the transcript first (or just double-click it)."); },
      note: () => this.cmd.addNote("key"),
      undo: () => this.undo(), redo: () => this.redo(),
      zoomIn: () => this.timeline.zoomBy(1.6), zoomOut: () => this.timeline.zoomBy(1 / 1.6),
      zoomFit: () => { this.timeline.fit(); this.logUi("zoom-fit"); },
      timelineView: () => this.timeline.setView(this.timeline.view === "cuts" ? "edit" : "cuts"),
      follow: () => this.timeline.toggleFollow(),
      captions: () => this.toggleCaptions("key"),
      camAuto: cam(0), camBoth: cam(1), cam1: cam(2), cam2: cam(3), cam3: cam(4), cam4: cam(5),
      find: () => this.transcript.focusSearch(),
      export: () => openExport(this),
      save: () => { this.saveNow(); toast("Saved. Your work is also saved automatically as you go."); },
      help: () => this.help(),
      escape: () => { closeMenu(); this.setSel(null); },
    });
  }

  shortcuts() {
    this.logUi("shortcuts");
    keysDialog(this.keymap, { onChange: (id) => { this.log("keys", { action: id, keys: id ? this.keymap.keys(id) : null }); this.updateTips(); this.timeline.updateTips?.(); } });
  }

  // ================================================================ export / save

  fileBase() { return safeFileName(this.project.name); }

  editedText() {
    const W = this.words(), fx = this.fixMap(), st = this.wordStates;
    const out = [];
    let spk = null, line = [];
    const flush = () => { if (line.length) out.push(`${this.people[spk]?.name || "Speaker"}: ${line.join(" ")}`); line = []; };
    for (let i = 0; i < W.length; i++) {
      if (st[i] === 1) continue;
      if (W[i].spk !== spk) { flush(); spk = W[i].spk; }
      const f = fx.get(i);
      if (f) { line.push(f.to); i = f.i1; } else line.push(W[i].w);
    }
    flush();
    return out.join("\n\n") + "\n";
  }

  /** files dropped on the editor: a subtitle file becomes the imported transcript */
  setupDrop() {
    const ed = $("#editor");
    if (ed.dataset.drop) return;
    ed.dataset.drop = "1";
    ed.addEventListener("dragover", (e) => { if ([...(e.dataTransfer?.types || [])].includes("Files")) { e.preventDefault(); ed.classList.add("drop-over"); } });
    ed.addEventListener("dragleave", (e) => { if (e.target === ed || !ed.contains(e.relatedTarget)) ed.classList.remove("drop-over"); });
    ed.addEventListener("drop", (e) => {
      e.preventDefault();
      ed.classList.remove("drop-over");
      const f = [...(e.dataTransfer?.files || [])][0];
      if (!f) return;
      if (/\.(srt|vtt|sbv|ass|ssa|txt|json)$/i.test(f.name)) this.importTranscript(f, "drop");
      else toast("To edit other recordings, close this project (house button, top right) and start a new one.", { ms: 5000 });
    });
  }

  snapshot() {
    const P = this.project;
    if (this._listen) { const L = this._listen; this.flushListen(); this._listen = { ...L, start: L.last }; }
    return {
      id: P.id, name: P.name, editor: P.editor, created: P.created, updated: Date.now(), app: APP_VERSION,
      files: P.files, people: P.people, duration: this.duration,
      tracks: Object.fromEntries(this.mics.map((m) => [m.id, {
        ...(m.legacyDb != null ? { gainDb: m.legacyDb } : { gainDb: m.gainDb || 0, trimDb: m.trimDb || 0, autoDb: m.autoDb || 0 }),
        offset: m.offset || 0, amp: m.amp || 1, db: !!m.db,
        ...(m.takes ? { parts: Object.fromEntries(m.parts.map((p) => [p.file.name, p.offset])) } : {}),
      }])),
      transcripts: P.transcripts, activeT: this.activeT,
      edit: this.edit, settings: this.settings, ui: P.ui,
      camOffsets: Object.fromEntries(this.cams.map((c) => [c.id, c.offset || 0])), sync: P.sync || null, arranged: P.arranged || null,
      log: this.rec.toJSON(),
    };
  }

  async saveNow() {
    if (!this.project) return;
    this.save.cancel();
    this.project.updated = Date.now();
    try {
      if (this.saveState) this.saveState.textContent = "Saving…";
      await store.saveProject(this.snapshot());
      if (this.saveState) { this.saveState.textContent = "Saved"; this.saveState.title = `Saved in this browser at ${new Date().toLocaleTimeString()}`; }
    } catch (e) {
      console.error(e);
      if (this.saveState) { this.saveState.textContent = "Not saved!"; this.saveState.classList.add("bad"); }
      if (!this._saveWarned) { this._saveWarned = true; toast("Couldn't save in this browser (private window, or the disk is full?). Download the project file now and then: Export → Captions & text → Project file.", { kind: "error", ms: 9000 }); }
    }
  }

  async closeProject() {
    this.log("close");
    await this.saveNow();
    location.reload();
  }

  settingsMenu(anchor) {
    const S = this.settings;
    const segRow = (label, help, opts, cur, set, key) => h("div.set-row", { "data-set": key }, h("div", h("b", label), help ? h("div.dim.small", help) : null),
      h("div.segs", opts.map(([v, l]) => h("button.seg" + (cur === v ? ".on" : ""), { onclick: (e) => { set(v); for (const b of e.currentTarget.parentElement.children) b.classList.toggle("on", b === e.currentTarget); } }, l))));
    const row = (label, key, opts, help) => segRow(label, help, opts, S[key], (v) => {
      const from = S[key]; S[key] = v; this.log("setting", { key, from, to: v });
      if (key === "pauseMin" || key === "pauseShow") { this.wordsChanged(); this.changed({ render: true, quiet: true }); }
      this.save();
    }, key);
    const pop = h("div.settings",
      h("h3", "Settings"),
      segRow("Automatic volume", "Evens out the voices so everyone is about as loud. Adjust a mic with its own slider.", [[true, "On"], [false, "Off"]], S.autoVolume !== false, (v) => this.setAutoVolume(v, "settings"), "autoVolume"),
      segRow("Voice cleanup", "Takes out rumble, turns each mic down between that person's phrases (less hiss and echo) and evens out loud and soft words.", [[true, "On"], [false, "Off"]], S.voice !== false, (v) => this.setVoice(v, "settings"), "voice"),
      h("div.set-sep"),
      row("Room kept before a cut", "padBefore", [[0.05, "50 ms"], [0.1, "100"], [0.15, "150"], [0.25, "250"]], "When you cut words: how much of the pause after the word before is kept."),
      row("Room kept after a cut", "padAfter", [[0.05, "50 ms"], [0.1, "100"], [0.15, "150"], [0.25, "250"]], "…and before the word after."),
      row("Crossfade for new cuts", "xf", [[0, "none"], [5, "5 ms"], [10, "10"], [20, "20"], [40, "40"]], "Blends the join so it doesn't click."),
      row("Shorten pauses to", "pauseKeep", [[0.2, "0.2 s"], [0.35, "0.35"], [0.5, "0.5"], [0.75, "0.75"]]),
      row("Show pauses longer than", "pauseShow", [[0.6, "0.6 s"], [0.9, "0.9"], [1.5, "1.5"], [99, "never"]]),
      row("Suggest cutting pauses over", "pauseMin", [[0.8, "0.8 s"], [1.0, "1.0"], [1.5, "1.5"], [2.5, "2.5"]]),
      row("Ask before cutting more than", "longCut", [[30, "30 s"], [60, "1 min"], [120, "2 min"], [1e9, "never"]]),
      h("div.set-sep"),
      h("div.set-row", h("div", h("b", "Keyboard shortcuts"), h("div.dim.small", "See every shortcut and change any of them.")),
        h("button", { onclick: () => { document.querySelector(".popover")?.remove(); this.shortcuts(); } }, icon("keyboard", 15), " Shortcuts")),
      h("div.set-foot.dim", `${APP_NAME} ${APP_VERSION}`));
    this.popover(pop, anchor.getBoundingClientRect());
  }

  help() {
    this.logUi("help");
    const k = (id) => { const ks = this.keymap.keys(id); return ks.length ? ks.slice(0, 2).map((x) => h("kbd", comboLabel(x))) : h("span.dim", "no key"); };
    const sec = (title, ...ps) => h("div.help-sec", h("h4", title), ...ps);
    let closeHelp = null;
    dialog({
      title: "How it works",
      wide: true,
      setup: ({ close }) => { closeHelp = close; },
      body: [
        h("div.help-cols",
          h("div",
            sec("Cut with the words", h("p", "Select words in the transcript (click, drag or Shift-click) and press ", k("cut"), ". Cut words turn red and are skipped when you play. To bring words back, select them and press ", k("restore"), ".")),
            sec("Cut on the timeline", h("p", "Drag across the timeline and press ", k("cut"), ". Drag the edge of a red cut to move it. Or split (", k("split"), ") before and after a part, click the piece in between and press ", k("cut"), ".")),
            sec("Fine-tune a cut", h("p", "Double-click a cut, or press ", k("fineTune"), ". You see the sound right before and after it, can move each edge by the millisecond and listen to the join until it sounds natural.")),
            sec("Mics", h("p", "Each mic has its own lane with volume, mute (M) and solo (S). Automatic volume evens out the voices (Settings). To silence one mic somewhere, like a cough, select that part on its lane and press ", k("muteMic"), ". Drag the line under a lane to make it taller or shorter."),
              h("p", "A recording that was stopped and started again is one lane: each take sits where it happened in the conversation. Right-click a take to move it.")),
            sec("Cameras", h("p", "Under the video: Auto shows whoever is talking, Side by side shows everyone, or pick one person. With a part selected, the buttons change only that part."),
              h("p", "A camera that was started earlier or later than the sound is lined up by itself when you first open the files. To do it again, or to move a camera by hand, right-click its lane.")),
            sec("Automatic transcript", h("p", "Transcript ▸ Automatic turns the speech into text. Choose the language spoken in the recording first, or let the app detect it. If it picked the wrong one, “Make it again…” above the transcript lets you choose again; your cuts stay.")),
            sec("Spelling and captions", h("p", "Double-click a word to fix its spelling; the captions follow. ", k("captions"), " turns captions on or off, and Aa changes how they look.")),
            sec("Saving and exporting", h("p", "Your work is saved in this browser as you go. Export (top right) makes the finished video with all of it applied."))),
          h("div",
            h("h4", "Keyboard shortcuts"),
            h("table.keys", ["play", "back5", "fwd5", "stepBack", "prevCut", "nextCut", "cut", "restore", "markIn", "markOut", "split", "fineTune", "muteMic", "fix", "playSel", "skipCuts", "undo", "redo", "find", "export"]
              .map((id) => h("tr", h("td", k(id)), h("td", KEY_ACTIONS.find((a) => a.id === id).label)))),
            h("button.help-keys", { onclick: () => { closeHelp?.(null); this.shortcuts(); } }, icon("keyboard", 15), " All shortcuts, and change them"),
            h("div.about", h("b", `${APP_NAME} ${APP_VERSION}`),
              h("div.dim.small", "Runs entirely in your browser: your recordings never leave your computer. Video export uses Mediabunny (MPL-2.0), automatic transcription uses Transformers.js (Apache-2.0)."))))
      ],
    });
  }
}

const app = new App();
window.psl = app;     // for debugging in the console
export default app;
