// Making sense of whatever was dropped: which files are recordings and which are system leftovers, whose each
// recording is, which audio and video belong to the same take, whether one person's files are takes (a recording
// that stopped and started again) or recordings running at the same time, and whether the drop is really several
// episodes. Pure functions (unit-tested): file names, kinds and lengths in, people and tracks out.
import { similarity } from "./srt.js";

/** hidden and system files that come along when a folder is dropped (".DS_Store", the "._name" twins external drives get) */
export function isJunk(name, path = "") {
  const n = String(name || "");
  if (!n || n.startsWith(".") || n.startsWith("~$")) return true;
  if (/^(thumbs\.db|desktop\.ini|icon\r?)$/i.test(n)) return true;
  return /(^|\/)(__MACOSX|\.Trashes|\.Spotlight-V100|\.fseventsd|\$RECYCLE\.BIN|System Volume Information)(\/|$)/i.test(String(path || ""));
}

// words in file names that say what kind of file it is, not whose
const KIND_WORDS = new Set(("raw audio video cfr vfr track tracks mic mics microphone cam camera cameras recording recordings rec " +
  "record final export exported edit edited copy proxy take takes part clip sound voice wav mp4 mov hd sd uhd 4k 1080p 720p " +
  "2160p 480p high low quality original orig processed enhanced magic isolated iso local remote separate individual file " +
  "lr stereo mono left right mix mixdown master program combined episode ep podcast show session interview new main backup " +
  "spare primary secondary alt one two three four five six first second third fourth last half pt early late wide close " +
  "closeup tight angle overhead broll").split(" "));
// what cameras and recorders call their files when nobody names them
const DEVICE_WORDS = new Set("img dsc dscn dscf mvi vid pxl clip gx gh gp memo voice track tr ch input scene shot roll reel".split(" "));
const MIX_WORDS = new Set("mix mixdown lr stereo master program combined".split(" "));

const words = (s) => String(s).replace(/\.[a-z0-9]{2,5}$/i, "").split(/[\s_\-.,()[\]{}+&@#=~]+/).filter(Boolean);

/** "audioSamPorter11234567" -> ["audio","Sam","Porter","11234567"] (names glued to codes) */
function unglue(tok) {
  if (!/\d/.test(tok) || !/[a-z]/i.test(tok)) return [tok];
  return tok.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/).filter(Boolean);
}

/**
 * the person a file name points to, or "" when it doesn't name anyone (camera and recorder files: "IMG_1234",
 * "C0001", "Tr1"). Recording apps often name tracks "<app>_<person>_raw-audio_<room>_1234": the part between the
 * first "_" and "_raw" / "_edit" / ... is the person.
 */
export function personFromName(name) {
  const base = String(name).replace(/\.[^.]+$/, "");
  const rv = base.match(/^[a-z0-9]+_(.+?)_(?:raw|edit|magic|processed|enhanced)[-_]/i);
  if (rv) return rv[1].replace(/[_-]+/g, " ").trim();
  return nameWords(name).join(" ");
}

/** the words of a file name that could be a name: no kind words, no numbers or codes, no device prefixes */
function nameWords(name) {
  const out = [];
  for (const raw of words(name)) {
    for (const t of unglue(raw)) {
      const low = t.toLowerCase();
      if (/\d/.test(t) || KIND_WORDS.has(low) || DEVICE_WORDS.has(low)) continue;
      if (raw !== t && !(/^[A-Z][a-z]{2,}$/.test(t) && /[aeiouy]/i.test(t))) continue;   // from a glued code: names only
      if (t.length < 2 && raw.length > 1) continue;
      out.push(t);
    }
  }
  return out;
}

/** does the name say "mix of everyone" (and nobody in particular)? */
export function isMixName(name) {
  return !personFromName(name) && words(name).some((w) => MIX_WORDS.has(w.toLowerCase()));
}

/** what audio and video of one take have in common: the name without the words for its kind ("..._raw-audio_..._4888") */
export function takeKey(name) {
  return words(name).map((w) => w.toLowerCase()).filter((w) => !KIND_WORDS.has(w)).join(" ");
}

const cap = (s) => String(s).replace(/(^|[\s'-])(\p{Ll})/gu, (m, a, b) => a + b.toUpperCase());

/**
 * a person name for every media file. Words every file shares (a show name in front of every file) are left out when
 * that still leaves the files told apart. files: [{name, person?}] (person: typed by someone, wins) -> ["Sam", "", ...]
 */
export function personNames(files) {
  const auto = files.map((f) => personFromName(f.name));
  const toks = auto.map((p) => p.toLowerCase().split(/\s+/).filter(Boolean));
  if (files.length > 1 && toks.every((t) => t.length > 1)) {
    const common = toks[0].filter((w) => toks.every((t) => t.includes(w)));
    if (common.length) {
      const left = toks.map((t) => t.filter((w) => !common.includes(w)));
      if (left.every((t) => t.length) && new Set(left.map((t) => t.join(" "))).size > 1) left.forEach((t, k) => { auto[k] = t.join(" "); });
    }
  }
  // a name that only adds words to another one ("Sam Early" next to "Sam", "Sam Porter" next to "Sam") is that
  // person's. Only for names taken from file names: a name someone typed stays as typed.
  const typed = files.map((f) => f.person != null && String(f.person).trim() !== "");
  const out = files.map((f, k) => cap((typed[k] ? f.person : auto[k]).trim()));
  const words2 = (n) => n.toLowerCase().split(/\s+/).filter(Boolean);
  const keys = [...new Set(out.map((n) => n.toLowerCase()).filter(Boolean))];
  const shorter = (key) => {
    const t = words2(key);
    const subs = keys.filter((o) => o !== key && words2(o).length < t.length && words2(o).every((w) => t.includes(w)));
    if (!subs.length) return null;
    const most = Math.max(...subs.map((o) => words2(o).length));
    const top = subs.filter((o) => words2(o).length === most);
    return top.length === 1 ? top[0] : null;                 // "Sam Alex" next to "Sam" and "Alex": nobody's
  };
  return out.map((n, k) => {
    if (typed[k] || !n) return n;
    let key = n.toLowerCase();
    for (let g = 0, s; g < 4 && (s = shorter(key)); g++) key = s;
    return key === n.toLowerCase() ? n : out.find((o) => o.toLowerCase() === key);
  });
}

const near = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
const dTol = (a, b) => Math.max(0.25, 0.002 * Math.max(a || 0, b || 0));        // same take: lengths within ~0.2 %

/**
 * Who has which tracks. media: [{id, kind: "audio"|"video", name, person?, duration?}] (person: as typed on the first
 * screen; empty = work it out from the name).
 * -> { people: [{name, ids}], mics: [{pi, parts: [id], takes: bool}], cams: [{pi, id, group}], pairs: {videoId: audioId},
 *      left: [{id, why}] (files not used, e.g. a mix of the other mics), notes: [string] }
 * Each mic is one lane: one recording, or the takes of one recording (placed one after another in time later).
 * Each camera keeps its own id; `group` puts the takes of one person's camera in one lane.
 * opts.session: how long the conversation is, when something else tells (the transcript's last line), in seconds.
 */
export function planTracks(media, { session: hint = 0 } = {}) {
  const names = personNames(media);
  const items = media.map((m, k) => ({ ...m, pname: names[k], key: takeKey(m.name), dur: Number(m.duration) }));
  const notes = [], left = [];
  // a file named like a mix of everyone ("..._LR", "stereo mix") is left out when the separate mics are there too
  const named = items.filter((x) => x.kind === "audio" && !isMixName(x.name));
  for (const x of items) {
    if (x.kind === "audio" && !x.person && named.length && isMixName(x.name)) { left.push({ id: x.id, why: "mix" }); x.skip = true; }
  }
  const use = items.filter((x) => !x.skip);

  // people: one per name; unnamed files are paired up (a video with the audio of the same length, then by order)
  const people = [];
  const personIdx = (name) => {
    const key = name.toLowerCase();
    // a typo ("harison") is the same person; "Person 1" and "Person 2" are not
    const digits = (s) => s.replace(/\D+/g, " ").trim();
    let i = people.findIndex((p) => p.key === key || (key && digits(p.key) === digits(key) && similarity(p.key, key) > 0.8));
    if (i < 0) { i = people.length; people.push({ key, name, ids: [] }); }
    return i;
  };
  for (const x of use) if (x.pname) x.pi = personIdx(x.pname);
  // (in file-name order: a camera's C0001 goes with the recorder's Tr1, however they were dropped)
  const nat = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  const anonV = use.filter((x) => !x.pname && x.kind === "video").sort(nat), anonA = use.filter((x) => !x.pname && x.kind === "audio").sort(nat);
  const freeA = new Set(anonA);
  for (const v of anonV) {
    let best = null;
    for (const a of freeA) if (near(a.dur, v.dur, dTol(a.dur, v.dur)) && (!best || Math.abs(a.dur - v.dur) < Math.abs(best.dur - v.dur))) best = a;
    if (best) { freeA.delete(best); v.mate = best; }
  }
  const restA = anonA.filter((a) => freeA.has(a));
  anonV.filter((v) => !v.mate).forEach((v, k) => { if (restA[k]) { v.mate = restA[k]; freeA.delete(restA[k]); } });
  let n = 0;
  const anonName = () => { const used = new Set(people.map((p) => p.key)); let s; do s = `Person ${++n}`; while (used.has(s.toLowerCase())); return s; };
  for (const v of anonV) { v.pi = personIdx(anonName()); if (v.mate) v.mate.pi = v.pi; }
  for (const a of anonA) if (a.pi == null) a.pi = personIdx(anonName());
  for (const x of use) people[x.pi].ids.push(x.id);

  // how long the conversation is, as far as everyone else's files tell
  const span = (xs) => {
    const d = xs.map((x) => x.dur).filter((v) => v > 0);
    return d.length ? Math.max(...d) : 0;
  };

  const mics = [], cams = [], pairs = {};
  // takes go in file-name order: "take 1" is the first by name (cameras and apps number their files), until the
  // sound says otherwise
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  const alike = (d) => d.every((v) => near(v, d[0], Math.max(2, d[0] * 0.02)));
  // each person's recording lengths (the audio files, else the videos), shortest first
  const lens = people.map((p, pi) => {
    const mine = use.filter((x) => x.pi === pi), a = mine.filter((x) => x.kind === "audio");
    return (a.length ? a : mine).map((x) => x.dur).filter((v) => v > 0).sort((x, y) => x - y);
  });
  // the whole session was stopped and started again: someone else has as many files, of the same lengths
  const mirrored = (pi) => lens[pi].length >= 2 && !alike(lens[pi]) &&
    lens.some((L, j) => j !== pi && L.length === lens[pi].length && L.every((v, k) => near(v, lens[pi][k], Math.max(2, v * 0.02))));
  people.forEach((p, pi) => {
    const mine = use.filter((x) => x.pi === pi);
    const auds = mine.filter((x) => x.kind === "audio"), vids = mine.filter((x) => x.kind === "video");
    // a video and the audio recorded with it (same take): same name apart from audio/video, and the same length
    const freeAud = new Set(auds);
    for (const v of vids) {
      const cands = [...freeAud].filter((a) => near(a.dur, v.dur, dTol(a.dur, v.dur)));
      const a = cands.find((c) => c.key === v.key) || (cands.length === 1 ? cands[0] : null);
      if (a) { freeAud.delete(a); pairs[v.id] = a.id; v.pair = a; }
    }
    const others = use.filter((x) => x.pi !== pi);
    const session = Math.max(span(others), hint > 0 ? hint : 0);
    // takes, or recordings running at the same time? Takes are each shorter than the conversation and add up to no
    // more than it (with room for gaps), or mirror someone else's takes. With nothing to compare with: files of one
    // length ran at the same time.
    const takes = (xs) => {
      const d = xs.map((x) => x.dur);
      if (xs.length < 2 || d.some((v) => !(v > 0))) return false;
      const total = d.reduce((s, v) => s + v, 0);
      if (session > 0 && d.every((v) => v <= session * 0.95) && total <= session * 1.15 + 10) return true;
      if (mirrored(pi)) return true;
      return session > 0 ? false : !alike(d);
    };
    // the sound: separate audio files, plus the sound of videos that no audio file covers
    let sound = [...auds];
    const covered = auds.reduce((s, a) => s + (a.dur > 0 ? a.dur : 0), 0);
    const rest = vids.filter((v) => !v.pair);
    if (!auds.length) sound = [...vids];
    else if (rest.length && session > 0 && covered < session * 0.85) sound = [...auds, ...rest];
    if (takes(sound)) {
      mics.push({ pi, parts: [...sound].sort(byName).map((s) => s.id), takes: true });
      notes.push({ kind: "takes", pi, n: sound.length });
    } else for (const s of sound) mics.push({ pi, parts: [s.id], takes: false });
    // cameras: the takes of one camera share a lane; cameras filming at the same time get one each
    const vTakes = takes(vids);
    (vTakes ? [...vids].sort(byName) : vids).forEach((v, k) => cams.push({ pi, id: v.id, group: vTakes || vids.length === 1 ? `${pi}` : `${pi}.${k}` }));
  });
  return { people: people.map((p) => ({ name: p.name, ids: p.ids })), mics, cams, pairs, left, notes };
}

const dirOf = (p) => { const s = String(p || "").replace(/\/+$/, ""); const i = s.lastIndexOf("/"); return i > 0 ? s.slice(0, i) : ""; };
const baseOf = (p) => String(p || "").split("/").pop();

/**
 * Files sorted into one folder per person ("Sam/…", "Alex/…"). -> Map(item -> the folder's name) for the files whose
 * own names don't say whose they are (camera and recorder files), or null when the folders aren't one per person.
 * items: [{path, kind}]
 */
export function personFolders(items) {
  const groups = new Map();
  for (const it of items) {
    if (it.kind !== "video" && it.kind !== "audio") continue;
    const d = dirOf(it.path);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(it);
  }
  if (groups.size < 2) return null;
  const seen = new Set(), out = new Map();
  for (const [dir, g] of groups) {
    const folder = nameWords(baseOf(dir) + ".dir").join(" ");      // (a stand-in extension: words() drops one)
    const own = new Set(g.map((x) => personFromName(baseOf(x.path)).toLowerCase()).filter(Boolean));
    if (own.size > 1) return null;                        // several people's files in one folder: not one folder each
    const key = own.size ? [...own][0] : folder.toLowerCase();
    if (!key || folder.length < 2 || seen.has(key)) return null;
    seen.add(key);
    for (const x of g) if (!personFromName(baseOf(x.path))) out.set(x, cap(folder));
  }
  return out;
}

/**
 * Several episodes in one drop (a folder of episode folders)? Files are grouped by their folder; it's a choice to make
 * when at least two folders each hold a whole episode (both video and audio, or a transcript, or 2+ recordings).
 * items: [{path, kind}] -> [{dir, items}] (sorted by folder name) or null
 */
export function episodesOf(items) {
  if (personFolders(items)) return null;                  // one episode, its files in a folder per person
  const groups = new Map();
  for (const it of items) {
    const d = dirOf(it.path);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(it);
  }
  const media = (g) => g.filter((x) => x.kind === "video" || x.kind === "audio");
  const whole = [...groups.entries()].filter(([, g]) => {
    const m = media(g);
    return m.length >= 2 || (m.length && g.some((x) => x.kind === "subs"));
  });
  if (whole.length < 2) return null;
  // one episode split into "audio" and "video" folders is still one episode
  const kinds = whole.map(([, g]) => new Set(media(g).map((x) => x.kind)));
  if (kinds.every((k) => k.size === 1) && new Set(kinds.map((k) => [...k][0])).size > 1 && whole.length === 2) return null;
  return whole.map(([dir, g]) => ({ dir, items: g })).sort((a, b) => a.dir.localeCompare(b.dir, undefined, { numeric: true }));
}
