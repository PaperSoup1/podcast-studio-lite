// Exports that aren't the video: the project file (.md: a readable summary of the edit, then all of its data, so the
// edit can be opened again or continued on another computer) and the edited sound (.wav). Also reads a project
// file back in.
import { fmtTime, fmtDur, fmtDelta, intervalsLength, lowerBound, median, mean } from "./util.js";
import { LOG_FORMAT, LOG_VERSION } from "./log.js";
import { APP_NAME, APP_VERSION } from "./version.js";
import { REASON_LABEL } from "./suggest.js";
import { applyMutes, interp } from "./engine.js";
import { readFiltered, applyCurve } from "./voice.js";
import { LoudnessMeter, TruePeak, Limiter } from "./loudness.js";

/** "about 25 min" - how long someone worked, said the way a person would */
function workSpan(sec) {
  if (!(sec > 0)) return "no recorded time";
  if (sec < 60) return "under a minute";
  const m = Math.round(sec / 60);
  return m < 60 ? `about ${m} min` : `about ${Math.floor(m / 60)} h ${m % 60} min`;
}

// the first line of every project file (the format name is kept as it was, so older files keep opening)
export const LOG_MARK = "<!-- podcast-studio-lite:edit-log v1 -->";
const DATA_HEADING = "## Project data";

/** H:MM:SS.sss */
export function clock3(t) {
  t = Math.max(0, t);
  const tot = Math.round(t * 1000);
  const h = Math.floor(tot / 3600000), m = Math.floor((tot % 3600000) / 60000), s = (tot % 60000) / 1000;
  return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(3).padStart(6, "0")}`;
}

const SRC_CODE = { est: "e", fit: "f", ref: "r", interp: "i", local: "l", word: "w" };
const pipeEsc = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
const ms = (x) => Math.round(x * 1000);

function cutRefined(c) {
  return (c.n || 0) > 0 || (c.auto && (Math.abs(c.a - c.auto.a) > 0.0005 || Math.abs(c.b - c.auto.b) > 0.0005));
}
const VIA_LABEL = { text: "transcript", timeline: "timeline", piece: "split", suggest: "suggestion", pause: "pause", bulk: "cut all" };
const VIA_PHRASE = { text: "from the transcript", timeline: "on the timeline", piece: "by splitting", suggest: "from suggestions", pause: "from pauses", bulk: "with “Cut all”" };
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** the whole edit and its history as plain data */
export function projectData(A) {
  const T = A.project.transcripts;
  const packWords = (ws) => ws.map((w) => [ms(w.s), ms(w.e), w.w, w.spk ?? null, SRC_CODE[w.src] || w.src || ""]);
  const S = A.suggestions();
  // compact rows (a long episode has thousands); the id is "<transcript>:<kind>:<first>-<last>"
  const sugg = S.map((s) => [s.i0, s.i1, s.reason, A.suggCut(s) ? "cut" : A.edit.sugg[s.sid]?.d === "keep" ? "keep" : "open",
    A.edit.sugg[s.sid]?.via || null, ms(s.a), ms(s.b), s.prior == null ? null : Math.round(s.prior * 100) / 100]);
  const rec = A.rec.toJSON();
  const U = T.uploaded;
  return {
    format: LOG_FORMAT, version: LOG_VERSION, app: APP_VERSION,
    exported: new Date().toISOString(),
    project: { id: A.project.id, name: A.project.name, created: A.project.created, updated: A.project.updated },
    editor: A.project.editor || "",
    device: A.project.device || null,
    files: A.project.files,
    people: A.project.people,
    duration: A.duration, edited: A.map.total, fps: A.fps || null,
    tracks: A.mics.map((m) => ({
      id: m.id, label: m.label, person: m.pi, file: (m.file || m.parts?.[0]?.file)?.name, gainDb: m.gainDb || 0, autoDb: m.autoDb || 0, trimDb: m.trimDb || 0,
      speechDb: m.speechDb ?? null, offset: m.offset || 0, sr: m.src?.sr,
      ...(m.takes ? { parts: m.parts.map((p) => ({ file: p.file.name, offset: p.offset, duration: Math.round(p.src.duration * 1000) / 1000, fromVideo: !!p.fromVideo })) } : {}),
    })),
    cams: A.cams.map((c) => ({ id: c.id, label: c.label, person: c.pi, lane: c.groupId || c.id, file: c.file?.name, offset: c.offset || 0, duration: Math.round((c.duration || 0) * 1000) / 1000 })),
    sync: A.project.sync || null,
    arranged: A.project.arranged || null,
    transcripts: {
      uploaded: U ? { name: U.name, cues: U.cues?.length || 0, cueList: (U.cues || []).map((c) => [c.a, c.b, c.text, c.spk ?? null]), fit: U.fit || null, words: packWords(U.words) } : null,
      local: T.local?.words?.length ? { model: T.local.model, language: T.local.language || null, device: T.local.device, done: !!T.local.done, words: packWords(T.local.words) } : null,
    },
    wordFormat: "[start_ms, end_ms, word, speaker (person index), timing: e = shared out over the line's time, w = the imported transcript's own word times, f = fitted (older versions), r = from the automatic transcript, i = in between, l = automatic transcript]",
    active: A.activeT,
    edit: A.edit,
    suggestionFormat: "[first word, last word, kind, decision: cut / keep / open (not decided), how it was decided, start_ms, end_ms, prior]",
    suggestions: sugg,
    settings: A.settings,
    captions: A.captions.style,
    stats: stats(A),
    sessions: rec.sessions,
    listened: rec.listened, listenedEdit: rec.listenedEdit,
    events: rec.events,
  };
}

export function stats(A) {
  const cuts = A.edit.cuts;
  const byVia = {};
  for (const c of cuts) byVia[c.via] = (byVia[c.via] || 0) + 1;
  const ev = A.rec.events;
  const count = (k) => ev.filter((e) => e.k === k).length;
  const S = A.suggestions();
  const sState = { cut: 0, keep: 0, open: 0 };
  for (const s of S) sState[A.suggCut(s) ? "cut" : A.edit.sugg[s.sid]?.d === "keep" ? "keep" : "open"]++;
  const listened = A.rec.listenedMerged();
  return {
    original: A.duration, edited: A.map.total, removed: A.duration - A.map.total,
    cuts: cuts.length, cutsByVia: byVia, refined: cuts.filter(cutRefined).length,
    fixes: A.edit.fixes.length, mutes: A.edit.mutes.length, cams: A.edit.cams.length, notes: A.edit.notes.length, splits: A.edit.splits.length,
    suggestions: { found: S.length, ...sState },
    undos: count("undo"), redos: count("redo"), uncut: count("uncut"), restores: count("restore"), edgeMoves: count("cut-edge"),
    refineOpens: count("refine-open"), refinePlays: count("refine-play"), plays: count("play"),
    listened: intervalsLength(listened), listenedShare: A.duration ? intervalsLength(listened) / A.duration : 0,
    listenedEditShare: A.map.total ? intervalsLength(A.rec.listenedEditMerged()) / A.map.total : 0,
    activeSeconds: Math.round(A.rec.activeSeconds()), sittings: A.rec.sessions.filter((s) => s.n > 2).length,
    events: ev.length,
  };
}

// ---------------------------------------------------------------- the project file (.md)

export function buildLogMarkdown(A) {
  const P = A.project, st = stats(A);
  const W = A.words();
  const fx = A.fixMap();
  const wtxt = (i) => fx.get(i)?.to || W[i]?.w || "";
  const ctx = (a, b) => {
    if (!W.length) return "";
    const i0 = lowerBound(W, (w) => w.e > a + 0.01), i1 = lowerBound(W, (w) => w.s >= b - 0.01) - 1;
    const before = []; for (let i = Math.max(0, i0 - 6); i < i0; i++) before.push(wtxt(i));
    const mid = []; for (let i = i0; i <= i1; i++) mid.push(wtxt(i));
    const after = []; for (let i = i1 + 1; i < Math.min(W.length, i1 + 7); i++) after.push(wtxt(i));
    return `…${before.join(" ")} **[${mid.join(" ") || "pause"}]** ${after.join(" ")}…`;
  };
  const when = new Date();
  const L = [];
  L.push(LOG_MARK);
  L.push(`# ${P.name}`);
  L.push("");
  L.push(`Project file · ${APP_NAME} ${APP_VERSION} · exported ${when.toLocaleString()}${P.device ? ` · device ${P.device}` : ""}`);
  L.push("");
  L.push(`Your edit and its full history. To continue editing, open ${APP_NAME} and drop this file together with the same recordings. The data at the end is what the app reads; the rest is a summary for people.`);
  L.push("");
  L.push("## Summary");
  L.push("");
  const pct = st.original ? ((st.removed / st.original) * 100).toFixed(1) : "0";
  L.push(`- Length: ${fmtTime(st.original, { dec: 1 })} → **${fmtTime(st.edited, { dec: 1 })}** after editing (−${fmtTime(st.removed, { dec: 1 })}, ${pct}% removed)`);
  const via = Object.entries(st.cutsByVia).map(([k, n]) => `${n} ${VIA_PHRASE[k] || k}`).join(", ");
  L.push(`- **${st.cuts} cut${st.cuts === 1 ? "" : "s"}**${via ? ` (${via})` : ""} · **${st.refined} fine-tuned**`);
  L.push(`- Spelling fixes: ${st.fixes} · mic mutes: ${st.mutes} · camera choices: ${st.cams} · notes: ${st.notes}`);
  L.push(`- Suggestions: ${st.suggestions.found} found → ${st.suggestions.cut} cut · ${st.suggestions.keep} kept · ${st.suggestions.open} not decided`);
  L.push(`- Changes of mind: ${plural(st.uncut, "cut")} taken back, ${plural(st.restores, "part")} brought back, ${plural(st.undos, "undo")}`);
  L.push(`- Listened to ${(st.listenedShare * 100).toFixed(0)}% of the original and ${(st.listenedEditShare * 100).toFixed(0)}% of the final edit`);
  L.push(`- Time spent: ${workSpan(st.activeSeconds)} of active work over ${Math.max(1, st.sittings)} sitting${st.sittings === 1 ? "" : "s"}`);
  L.push(`- Transcript: ${A.activeT === "local" ? "automatic" : "imported (" + (P.transcripts.uploaded?.name || "subtitle file") + ")"}`);
  L.push("");

  // cuts
  L.push("## Cuts");
  L.push("");
  if (!A.edit.cuts.length) L.push("_No cuts._");
  else {
    L.push("| # | at (original) | length | made with | what was removed (in context) | fine-tuned |");
    L.push("|---|---|---|---|---|---|");
    A.edit.cuts.forEach((c, k) => {
      const ref = cutRefined(c) && c.auto ? [Math.abs(c.a - c.auto.a) > 0.0005 ? `start ${fmtDelta(c.a - c.auto.a)}` : "", Math.abs(c.b - c.auto.b) > 0.0005 ? `end ${fmtDelta(c.b - c.auto.b)}` : ""].filter(Boolean).join(", ") || "checked" : "";
      L.push(`| ${k + 1} | ${clock3(c.a)} | ${fmtDur(c.b - c.a)} | ${VIA_LABEL[c.via] || c.via}${c.reason ? ` · ${REASON_LABEL[c.reason] || c.reason}` : ""} | ${pipeEsc(ctx(c.a, c.b))} | ${ref}${(c.xf ?? 10) !== 10 ? ` · crossfade ${c.xf} ms` : ""} |`);
    });
  }
  L.push("");

  // fine-tuning detail
  const edgeEv = A.rec.events.filter((e) => e.k === "cut-edge");
  if (edgeEv.length || st.refineOpens) {
    L.push("## Fine-tuning");
    L.push("");
    const refined = A.edit.cuts.filter(cutRefined);
    const da = refined.filter((c) => c.auto && Math.abs(c.a - c.auto.a) > 0.0005).map((c) => (c.a - c.auto.a) * 1000);
    const db = refined.filter((c) => c.auto && Math.abs(c.b - c.auto.b) > 0.0005).map((c) => (c.b - c.auto.b) * 1000);
    if (da.length) L.push(`- Cut **starts** moved ${da.length}×, typically ${fmtDelta(median(da) / 1000)} (average ${fmtDelta(mean(da) / 1000)}) from where they were first made.`);
    if (db.length) L.push(`- Cut **ends** moved ${db.length}×, typically ${fmtDelta(median(db) / 1000)} (average ${fmtDelta(mean(db) / 1000)}).`);
    L.push(`- ${st.edgeMoves} edge moves in total; the fine-tune view was opened ${st.refineOpens}× with ${st.refinePlays} listens inside it.`);
    const gaps = edgeEv.filter((e) => e.near != null).map((e) => e.near);
    if (gaps.length) L.push(`- Room left between a cut edge and the nearest kept word: median ${Math.round(median(gaps))} ms.`);
    L.push("");
    if (refined.length) {
      L.push("| cut | start: first → final | end: first → final | crossfade | listens |");
      L.push("|---|---|---|---|---|");
      for (const c of refined) {
        const plays = A.rec.events.filter((e) => e.k === "refine-play" && e.id === c.id).length;
        L.push(`| ${A.edit.cuts.indexOf(c) + 1} | ${c.auto ? clock3(c.auto.a) : "?"} → ${clock3(c.a)} | ${c.auto ? clock3(c.auto.b) : "?"} → ${clock3(c.b)} | ${c.xf ?? 10} ms | ${plays} |`);
      }
      L.push("");
    }
  }

  // fixes
  L.push("## Spelling fixes");
  L.push("");
  if (!A.edit.fixes.length) L.push("_None._");
  else {
    L.push("| was | now | where | every copy? |");
    L.push("|---|---|---|---|");
    for (const f of A.edit.fixes) L.push(`| ${pipeEsc(f.from)} | **${pipeEsc(f.to)}** | ${clock3(f.s ?? 0)} (${f.t === "local" ? "automatic transcript" : "imported transcript"}) | ${f.all ? "yes" : "this one"} |`);
  }
  L.push("");

  if (A.edit.mutes.length) {
    L.push(`## Mic mutes (one mic silenced, ${A.mics.length > 2 ? "the others" : "the other"} kept)`);
    L.push("");
    L.push("| mic | from | to | length | what that mic had there |");
    L.push("|---|---|---|---|---|");
    for (const m of A.edit.mutes) {
      const t = A.mics.find((x) => x.id === m.track);
      L.push(`| ${t?.label || m.track} | ${clock3(m.a)} | ${clock3(m.b)} | ${fmtDur(m.b - m.a)} | ${pipeEsc(A.wordsText(m.a, m.b, 0.5, t?.pi) || "(no words: noise or breath)")} |`);
    }
    L.push("");
  }
  if (A.edit.cams.length || (A.edit.camMode && A.edit.camMode !== "auto")) {
    L.push("## Cameras");
    L.push("");
    const camName = (id) => (id === "both" ? "all cameras side by side" : id === "auto" ? "automatic" : (A.cams.find((c) => c.id === id)?.label || id) + "'s camera");
    L.push(`- Whole video: ${camName(A.edit.camMode || "auto")}`);
    for (const k of A.edit.cams) L.push(`- ${clock3(k.a)} – ${clock3(k.b)}: ${camName(k.cam)}`);
    L.push("");
  }

  // suggestions
  const S = A.suggestions();
  if (S.length) {
    L.push("## Suggestions");
    L.push("");
    const byR = {};
    for (const s of S) {
      const d = A.suggCut(s) ? "cut" : A.edit.sugg[s.sid]?.d === "keep" ? "keep" : "open";
      (byR[s.reason] ||= { cut: 0, keep: 0, open: 0 })[d]++;
    }
    L.push("| kind | cut | kept | not decided |");
    L.push("|---|---|---|---|");
    for (const [r, v] of Object.entries(byR)) L.push(`| ${REASON_LABEL[r] || r} | ${v.cut} | ${v.keep} | ${v.open} |`);
    L.push("");
    const kept = S.filter((s) => A.edit.sugg[s.sid]?.d === "keep" && !A.suggCut(s));
    if (kept.length) {
      L.push("Kept on purpose:");
      L.push("");
      for (const s of kept.slice(0, 200)) L.push(`- ${clock3(s.a)} ${REASON_LABEL[s.reason] || s.reason}: ${ctx(s.a, s.b)}`);
      L.push("");
    }
  }

  // changed minds
  const undone = A.rec.events.filter((e) => e.k === "uncut" || e.k === "restore");
  if (undone.length) {
    L.push("## Cuts taken back");
    L.push("");
    for (const e of undone.slice(0, 300)) {
      if (e.k === "uncut") L.push(`- cut ${clock3(e.a)} – ${clock3(e.b)} (${fmtDur(e.b - e.a)}) taken back after ${fmtDur(e.age || 0)}${e.words ? `: “${e.words}”` : ""}`);
      else L.push(`- brought back ${clock3(e.a)} – ${clock3(e.b)}${e.words ? `: “${e.words}”` : ""}`);
    }
    L.push("");
  }
  if (A.edit.notes.length) {
    L.push("## Notes");
    L.push("");
    for (const n of A.edit.notes) L.push(`- **${clock3(n.t)}** ${n.text}`);
    L.push("");
  }

  // listening
  L.push("## Listening");
  L.push("");
  const heard = A.rec.listenedMerged();
  const gaps = [];
  let t = 0;
  for (const [a, b] of heard) { if (a - t > 20) gaps.push([t, a]); t = Math.max(t, b); }
  if (A.duration - t > 20) gaps.push([t, A.duration]);
  L.push(`- Heard ${fmtDur(intervalsLength(heard))} of ${fmtDur(A.duration)} (${(st.listenedShare * 100).toFixed(0)}%).`);
  if (gaps.length) L.push(`- Never played (longer than 20 s): ${gaps.slice(0, 40).map(([a, b]) => `${fmtTime(a, { dec: 0 })}–${fmtTime(b, { dec: 0 })}`).join(", ")}`);
  L.push("");

  L.push(DATA_HEADING);
  L.push("");
  L.push(`Format \`${LOG_FORMAT}\` v${LOG_VERSION}. Times are seconds on the original timeline unless a field says ms.`);
  L.push("");
  L.push("```json");
  L.push(JSON.stringify(projectData(A)));
  L.push("```");
  L.push("");
  return L.join("\n");
}

/** the data in a project file (.md), or a bare .json; files from early versions used another heading */
export function parseLog(text) {
  const t = String(text);
  let json = null;
  const i = Math.max(t.lastIndexOf(DATA_HEADING), t.lastIndexOf("## Machine data"));
  if (i >= 0) {
    const m = t.slice(i).match(/```json\s*\n([\s\S]*?)\n```/);
    if (m) json = m[1];
  } else if (/^\s*\{/.test(t)) json = t;
  if (!json) return null;
  try {
    const d = JSON.parse(json);
    return d && d.format === LOG_FORMAT ? d : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- edited sound (.wav)

function wavHeader(n, sr, ch = 1) {
  const b = new ArrayBuffer(44), v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2 * ch, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, sr, true);
  v.setUint32(28, sr * 2 * ch, true); v.setUint16(32, 2 * ch, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, n * 2 * ch, true);
  return b;
}

/** export loudness choices: target = loudness on a stereo player (LUFS); a mono file is made 3 dB lower (AES TD1004) */
export const LOUDNESS = [
  { id: "-14", target: -14, label: "−14 LUFS", hint: "video sites and streaming services" },
  { id: "-16", target: -16, label: "−16 LUFS", hint: "podcast apps" },
  { id: "off", target: null, label: "As it sounds", hint: "no change, only a limiter against clipping" },
];
export const TRUE_PEAK = -1;                 // dBTP ceiling of a loudness-matched file
const TP_CEILING = 10 ** ((TRUE_PEAK - 0.2) / 20);   // what the true-peak limiter aims under (0.2 dB to spare)
const PLAIN_CEILING = 10 ** (-1 / 20);        // with loudness off: only keep it from clipping

/**
 * The edit's sound exactly like playback: equal-power crossfade at every join, mic mutes and mic volumes applied
 * (and voice cleanup when it's on), then the loudness gain and a look-ahead limiter. Read in blocks of about a second
 * so a long episode never has to fit in memory.
 * which: "mix" or a mic id. loudness: a LOUDNESS id ("-14", "-16", "off"); channels: how many (identical) channels the
 * file will have (a mono file is made 3 dB lower than a stereo one, so both sound the same).
 * -> {sr, frames (total samples), prepare(onProgress) (measures the loudness first, when there's a target),
 *     chunks(): async iterator of Float32Array (mono), report(): what it measured and did}
 */
export function editedAudio(A, { which = "mix", isCancelled, block = 1, sampleRate = 0, loudness = "off", channels = 2 } = {}) {
  const mics = A.mics.filter((m) => m.src && (which === "mix" || m.id === which));
  if (!mics.length) throw new Error("no audio");
  const sr = sampleRate || mics[0].src.sr;
  const segs = A.map.segs;
  const xfOf = (k) => (k > 0 && k < segs.length ? Math.round((A.xfFor(segs[k - 1][1], segs[k][0]) * sr) / 2) : 0);   // half-crossfade at join k (before seg k)
  const gains = mics.map((m) => 10 ** ((m.gainDb || 0) / 20));
  let frames = 0;
  for (const [pa, pb] of segs) frames += Math.round(pb * sr) - Math.round(pa * sr);
  const B = Math.max(1024, Math.round(block * sr));
  // (with voice cleanup on, each mic's rumble filter runs here and its gain curve below, the same as playback)
  const raw = (m, x0, x1) => (m.curve ? readFiltered((p, q) => m.src.readRaw(p, q), x0, x1, m.src.sr) : m.src.readRaw(x0, x1));
  const read = async (m, s0, s1) => {
    const off = (m.offset || 0) * sr;
    if (m.src.sr === sr) return raw(m, Math.round(s0 - off), Math.round(s1 - off));
    const r = m.src.sr / sr, q0 = Math.floor((s0 - off) * r) - 1;
    return interp(await raw(m, q0, Math.ceil((s1 - off) * r) + 2), (s0 - off) * r - q0, r, s1 - s0);
  };
  async function* mixed() {
    let carry = null;
    for (let k = 0; k < segs.length; k++) {
      const [pa, pb] = segs[k];
      const xin = xfOf(k), xout = xfOf(k + 1);
      const a = Math.round(pa * sr) - xin, n = Math.round(pb * sr) + xout - a;
      const fin = Math.min(n, xin ? xin * 2 : k === 0 ? Math.round(0.004 * sr) : 0);
      const fout = Math.min(n, xout ? xout * 2 : k === segs.length - 1 ? Math.round(0.004 * sr) : 0);
      const keepTail = k < segs.length - 1 ? xout * 2 : 0;       // the fade-out overlaps the next piece's fade-in
      const emitEnd = n - keepTail;
      const nextCarry = keepTail ? new Float32Array(keepTail) : null;
      for (let p0 = 0; p0 < n; p0 += B) {
        if (isCancelled?.()) throw new Error("cancelled");
        const p1 = Math.min(n, p0 + B);
        const buf = new Float32Array(p1 - p0);
        for (let j = 0; j < mics.length; j++) {
          const pcm = await read(mics[j], a + p0, a + p1);
          applyMutes(pcm, A.edit.mutes, mics[j].id, (a + p0) / sr, sr);
          if (mics[j].curve) applyCurve(pcm, mics[j].curve, (a + p0) / sr, sr);
          const g = gains[j];
          for (let i = 0; i < buf.length; i++) buf[i] += (pcm[i] || 0) * g;
        }
        for (let i = 0; i < buf.length; i++) {
          const q = p0 + i;
          if (q < fin) buf[i] *= xin ? Math.sin((Math.PI / 2) * (q / fin)) : q / fin;
          const r = n - 1 - q;
          if (r < fout) buf[i] *= xout ? Math.sin((Math.PI / 2) * (r / fout)) : r / fout;
          if (carry && q < carry.length) buf[i] += carry[q];
        }
        if (nextCarry && p1 > emitEnd) nextCarry.set(buf.subarray(Math.max(0, emitEnd - p0)), Math.max(0, p0 - emitEnd));
        const out = buf.subarray(0, Math.max(0, Math.min(buf.length, emitEnd - p0)));
        if (out.length) yield out;
      }
      carry = nextCarry;
    }
  }
  // loudness: measured once over the whole mix (prepare), then one gain for all of it and the limiter for the peaks
  const L = LOUDNESS.find((x) => x.id === String(loudness)) || LOUDNESS[LOUDNESS.length - 1];
  const target = L.target == null ? null : L.target - (channels === 1 ? 3 : 0);
  const rep = { loudness: L.id, target, channels, measured: null, gainDb: 0, lufs: null, truePeak: null, lra: null, limited: 0 };
  let gain = 1;
  async function prepare(onProgress) {
    if (target == null) return rep;
    const m = new LoudnessMeter(sr, { channels });
    let done = 0;
    for await (const x of mixed()) {
      m.push(x);
      done += x.length;
      onProgress?.(Math.min(1, done / Math.max(1, frames)));
    }
    const I = m.integrated();
    rep.measured = Number.isFinite(I) ? Math.round(I * 10) / 10 : null;
    // (a mix with no sound at all stays as it is; a very quiet one is raised at most 30 dB)
    rep.gainDb = Number.isFinite(I) ? Math.max(-30, Math.min(30, target - I)) : 0;
    gain = 10 ** (rep.gainDb / 20);
    return rep;
  }
  async function* chunks() {
    const lim = target == null ? new Limiter(sr, { ceiling: PLAIN_CEILING, lookaheadMs: 5, releaseMs: 60 })
      : new Limiter(sr, { ceiling: TP_CEILING, lookaheadMs: 5, releaseMs: 60, truePeak: true });
    const meter = new LoudnessMeter(sr, { channels }), tp = new TruePeak();
    let skip = lim.latency;
    const out = (y) => { meter.push(y); tp.push(y); return y; };
    for await (const x of mixed()) {
      if (gain !== 1) for (let i = 0; i < x.length; i++) x[i] *= gain;
      let y = lim.process(x);
      if (skip) { const k = Math.min(skip, y.length); y = y.subarray(k); skip -= k; }
      if (y.length) yield out(y);
    }
    const tail = lim.flush();
    if (tail.length) yield out(tail.subarray(0, Math.max(0, tail.length - skip)));
    const I = meter.integrated();
    rep.lufs = Number.isFinite(I) ? Math.round(I * 10) / 10 : null;
    rep.truePeak = Number.isFinite(tp.db) ? Math.round(tp.db * 10) / 10 : null;
    rep.lra = Math.round(meter.range() * 10) / 10;
    rep.limited = Math.round((lim.reduced / Math.max(1, frames)) * 1000) / 10;      // % of the time the limiter worked
  }
  return { sr, frames, chunks, prepare, report: () => rep };
}

/**
 * The edit as a 16-bit WAV file (same sound as the video export). which: "mix" or a mic id.
 * writable (a file being written): the sound goes straight into it, block by block, and the header (which needs the
 * final length) is written last, so even a three-hour episode never has to fit in memory -> {bytes}. Without: -> Blob
 */
export async function renderEditedWav(A, { which = "mix", onProgress, onMeasure, isCancelled, writable = null, loudness = "off" } = {}) {
  const au = editedAudio(A, { which, isCancelled, loudness, channels: 1 });
  await au.prepare(onMeasure);
  const parts = [];
  let total = 0, n = 0;
  if (writable) await writable.write(new Uint8Array(44));           // room for the header
  for await (const pcm of au.chunks()) {
    const i16 = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) { const v = Math.max(-1, Math.min(1, pcm[i])); i16[i] = v < 0 ? v * 32768 : v * 32767; }
    if (writable) await writable.write(i16); else parts.push(i16);
    total += i16.length;
    onProgress?.(Math.min(1, total / Math.max(1, au.frames)));
    if (++n % 8 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  if (writable) {
    await writable.write({ type: "write", position: 0, data: wavHeader(total, au.sr) });
    await writable.close();
    return { bytes: 44 + total * 2, sound: au.report() };
  }
  return { blob: new Blob([wavHeader(total, au.sr), ...parts], { type: "audio/wav" }), sound: au.report() };
}
