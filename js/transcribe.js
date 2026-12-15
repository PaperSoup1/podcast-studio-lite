// Automatic transcript (optional): the mics are mixed, cut into ≤30 s pieces at quiet moments (so no word is
// split), resampled to 16 kHz and sent to the speech recognizer (transcribe-worker.js). Words come back with
// their own timings. Progress is kept, so it can be stopped and picked up later.
import { Emitter, clamp, r3 } from "./util.js";
import { ENV_HOP } from "./media.js";

// English has recognizers of its own. Every other language uses the ones that know about a hundred languages: those make
// more mistakes than an English one of the same size, so they start with the bigger one.
// mb: the download [for the processor, for the graphics card (which needs the bigger files)]
export const MODELS = [
  { id: "onnx-community/whisper-tiny.en_timestamped", label: "Fast", mb: [40, 120], note: "less accurate", en: true },
  { id: "onnx-community/whisper-base.en_timestamped", label: "Balanced", mb: [80, 210], en: true, def: true },
  { id: "onnx-community/whisper-small.en_timestamped", label: "Most accurate", mb: [250, 590], note: "slower", en: true },
  { id: "onnx-community/whisper-base_timestamped", label: "Fast", mb: [80, 210], note: "less accurate", en: false },
  { id: "onnx-community/whisper-small_timestamped", label: "Most accurate", mb: [250, 590], note: "slower", en: false, def: true },
];

/** "work it out from the recording" */
export const AUTO = "auto";
/** the languages the recognizers know (Whisper's own codes) */
export const LANGUAGES = ("en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te " +
  "fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my " +
  "bo tl mg as tt haw ln ha ba jw su").split(" ");

const MORE_NAMES = { ba: "Bashkir", bo: "Tibetan" };      // the two a browser's own list lacks
/** "ru" -> "Russian" (the browser knows the names) */
export function languageName(code) {
  if (code === AUTO) return "Detect automatically";
  let name = "";
  try { name = new Intl.DisplayNames(["en"], { type: "language" }).of(code) || ""; } catch { /* not a language code */ }
  return name && name !== code ? name : MORE_NAMES[code] || code;
}

/** the list to pick from: English, "detect", then every other language by name, each with its own name for itself */
export function languageChoices() {
  const own = (code) => { try { return new Intl.DisplayNames([code], { type: "language" }).of(code) || ""; } catch { return ""; } };
  const rest = LANGUAGES.filter((c) => c !== "en").map((c) => {
    const name = languageName(c), self = own(c);
    return { code: c, label: self && self !== c && !name.toLowerCase().startsWith(self.toLowerCase()) ? `${name} (${self})` : name, name };
  }).sort((a, b) => a.name.localeCompare(b.name, "en"));
  return [{ code: "en", label: "English" }, { code: AUTO, label: languageName(AUTO) }, ...rest.map(({ code, label }) => ({ code, label }))];
}

/** the recognizers for a language, and the one it starts with */
export const modelsFor = (language) => MODELS.filter((m) => m.en === (language === "en"));
export const defaultModel = (language) => modelsFor(language).find((m) => m.def);

/** the language an automatic transcript was made in. Older versions didn't keep it: an English recognizer means English,
 *  the others were told English whenever nothing had been typed, so that one is worked out from the recording now. */
export const languageOf = (L) => L?.language || (L?.model ? (MODELS.find((m) => m.id === L.model)?.en ? "en" : AUTO) : null);

/** several pieces' guesses (each {code: how sure, 0..1}) put together -> [code, how sure], or null */
export function pickLanguage(guesses) {
  const sum = {};
  for (const g of guesses) for (const [c, p] of Object.entries(g)) sum[c] = (sum[c] || 0) + p / guesses.length;
  return Object.entries(sum).sort((a, b) => b[1] - a[1])[0] || null;
}

/**
 * Pieces of at most `max` seconds that end in the quietest 200 ms found between `min` and `max`.
 * env: loudness (10 ms frames) of all mics together. -> [[a, b, speech]] (speech = share of loud frames)
 */
export function planWindows(env, duration, { from = 0, min = 18, max = 29.5, thr = 0 } = {}) {
  const out = [];
  let t = from;
  const F = (x) => Math.floor(x / ENV_HOP);
  while (t < duration - 0.3) {
    let b;
    if (t + max >= duration) b = duration;
    else {
      const w = 20;                                     // 200 ms
      let best = t + max, bv = Infinity;
      for (let f = F(t + min); f + w < F(t + max); f++) {
        let s = 0;
        for (let k = f; k < f + w; k++) s += env[k] || 0;
        if (s < bv) { bv = s; best = (f + w / 2) * ENV_HOP; }
      }
      b = best;
    }
    let loud = 0, n = 0;
    for (let f = F(t); f < F(b); f++) { n++; if ((env[f] || 0) > thr) loud++; }
    out.push([r3(t), r3(b), n ? loud / n : 0]);
    t = b;
  }
  return out;
}

/** box-filtered downsample (good enough for speech recognition) */
export function to16k(x, sr) {
  const r = sr / 16000;
  const n = Math.floor(x.length / r);
  const out = new Float32Array(n);
  const half = Math.max(0.5, r / 2);
  for (let i = 0; i < n; i++) {
    const c = i * r, a = Math.max(0, Math.floor(c - half)), b = Math.min(x.length, Math.ceil(c + half));
    let s = 0;
    for (let k = a; k < b; k++) s += x[k];
    out[i] = s / Math.max(1, b - a);
  }
  return out;
}

// writing without spaces between words: there, a piece that starts without a space is a word of its own
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** recognizer "chunks" -> words with absolute times */
export function chunksToWords(chunks, offset, winLen) {
  const words = [];
  for (const c of chunks) {
    const raw = String(c.text || ""), text = raw.trim();
    if (!text) continue;
    // a new word starts with a space: "well" + "-known", "что" + "-то" and a closing "»." belong to the word before
    const prev = words[words.length - 1];
    if (prev && !NO_SPACES.test(text) && !NO_SPACES.test(prev.w) && (!/^\s/.test(raw) || /^[»”’)\]}.,!?…:;]+$/u.test(text))) {
      prev.w += text;
      const end = c.timestamp?.[1];
      if (Number.isFinite(end)) prev.e = Math.max(prev.e, r3(offset + clamp(end, 0, winLen + 0.5)));
      continue;
    }
    let [s, e] = c.timestamp || [];
    if (!Number.isFinite(s)) continue;
    if (!Number.isFinite(e)) e = s + 0.3;
    s = clamp(s, 0, winLen); e = clamp(Math.max(e, s + 0.02), 0, winLen + 0.5);
    for (const [k, part] of text.split(/\s+/).entries()) {       // rare: a "word" with a space inside
      const n = text.split(/\s+/).length;
      const ps = s + ((e - s) * k) / n, pe = s + ((e - s) * (k + 1)) / n;
      words.push({ w: part, s: r3(offset + ps), e: r3(offset + pe), src: "local" });
    }
  }
  return words;
}

export class LocalTranscriber extends Emitter {
  /** mics: [{src, offset}], env: combined loudness, thr: speech threshold of env */
  constructor({ mics, env, thr, duration }) {
    super();
    this.mics = mics; this.env = env; this.thr = thr; this.duration = duration;
    this.worker = null;
    this.running = false;
  }

  /**
   * state: {model, language, words, next (seconds done)} - continues from state.next.
   * language: a code from LANGUAGES, or AUTO: worked out from the first pieces with speech, then kept in state.language.
   */
  async start({ model, gpu = false, language = AUTO, state }) {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    const st = state;
    st.model = model; st.language = language; st.words ||= []; st.next ||= 0; st.started ||= Date.now();
    const device = gpu && "gpu" in navigator ? "webgpu" : "wasm";
    const dtype = device === "webgpu" ? { encoder_model: "fp32", decoder_model_merged: "q4" } : "q8";
    st.device = device;
    this.emit("status", { phase: "loading", text: "Getting the speech recognizer ready…" });
    this.worker = new Worker(new URL("./transcribe-worker.js", import.meta.url), { type: "module" });
    const pending = new Map();
    let seq = 0;
    const ready = new Promise((res, rej) => {
      this.worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === "download") this.emit("status", { phase: "download", loaded: m.loaded, total: m.total, text: m.total ? `Downloading the speech recognizer… ${Math.round((m.loaded / m.total) * 100)}%` : "Downloading the speech recognizer…" });
        else if (m.type === "downloaded") this.emit("status", { phase: "downloaded", ms: m.ms, bytes: m.bytes, text: "Download complete. Starting…" });
        else if (m.type === "note") this.emit("note", m.message, m.detail);
        else if (m.type === "ready") res();
        else if (m.type === "result" || m.type === "error") {
          const p = pending.get(m.id);
          if (p) { pending.delete(m.id); m.type === "result" ? p.res(m) : p.rej(new Error(m.message)); }
          else if (m.type === "error") rej(new Error(m.message));
        }
      };
      this.worker.onerror = (e) => rej(new Error(e.message || "worker failed"));
    });
    const ask = (type, audio) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); this.worker.postMessage({ type, id, audio, language: st.language }, [audio.buffer]); });
    let end;
    try {
      this.worker.postMessage({ type: "load", model, device, dtype });
      await ready;
      this.emit("status", { phase: "run", text: "Transcribing…" });
      const wins = planWindows(this.env, this.duration, { from: st.next, thr: this.thr });
      if (st.language === AUTO) await this.findLanguage(wins, ask, st);
      const t0 = performance.now(), done0 = st.next;
      for (const [a, b, speech] of wins) {
        if (this.stopped) break;
        if (speech < 0.02) { st.next = b; this.emit("progress", { done: b, total: this.duration, words: st.words.length }); continue; }
        const audio = await this.mix(a, b);
        const res = await ask("run", audio);
        if (this.stopped) break;
        const ws = chunksToWords(res.chunks, a, b - a);
        st.words.push(...ws);
        st.next = b;
        const rate = (b - done0) / ((performance.now() - t0) / 1000);
        this.emit("progress", { done: b, total: this.duration, words: st.words.length, rate, eta: (this.duration - b) / Math.max(0.01, rate), added: ws });
      }
      st.done = st.next >= this.duration - 0.31;
      if (st.done) st.finished = Date.now();
      end = ["finished", { done: st.done, stopped: this.stopped }];
    } catch (err) {
      end = ["failed", err];
    }
    // not running any more by the time anyone hears about it (the panel used to keep its "Transcribing… Stop" line)
    this.running = false;
    this.worker?.terminate();
    this.worker = null;
    this.emit(...end);
  }

  stop() { this.stopped = true; }

  /** which language is spoken: the recognizer's guess for the first pieces with clear speech, until it's sure (at most 4) */
  async findLanguage(wins, ask, st) {
    this.emit("status", { phase: "run", text: "Finding out which language is spoken…" });
    const talk = wins.filter((w) => w[2] >= 0.25), guesses = [];
    for (const [a, b] of (talk.length ? talk : wins).slice(0, 4)) {
      if (this.stopped) return;
      guesses.push((await ask("language", await this.mix(a, b))).guess);
      const [code, sure] = pickLanguage(guesses) || [];
      if (code && sure > 0.8) break;
    }
    const best = pickLanguage(guesses);
    if (!best) return;
    st.language = best[0];
    this.emit("language", { language: best[0], sure: Math.round(best[1] * 100) / 100, pieces: guesses.length });
    this.emit("status", { phase: "run", text: "Transcribing…" });
  }

  /** all mics summed for raw [a,b] -> 16 kHz mono */
  async mix(a, b) {
    let mix = null, sr = 0;
    for (const m of this.mics) {
      const s = m.src;
      const s0 = Math.round((a - (m.offset || 0)) * s.sr), s1 = Math.round((b - (m.offset || 0)) * s.sr);
      const pcm = await s.readRaw(Math.max(0, s0), Math.max(0, s1));
      if (!mix) { mix = new Float32Array(s1 - s0); sr = s.sr; }
      const shift = Math.max(0, -s0), g = m.gain || 1;
      if (s.sr === sr) for (let i = 0; i < pcm.length && i + shift < mix.length; i++) mix[i + shift] += pcm[i] * g;
      else { const r = s.sr / sr; for (let i = shift; i < mix.length; i++) mix[i] += (pcm[Math.floor((i - shift) * r)] || 0) * g; }
    }
    let peak = 0;
    for (let i = 0; i < mix.length; i++) { const v = Math.abs(mix[i]); if (v > peak) peak = v; }
    if (peak > 0.98) { const g = 0.98 / peak; for (let i = 0; i < mix.length; i++) mix[i] *= g; }
    return to16k(mix, sr);
  }
}
