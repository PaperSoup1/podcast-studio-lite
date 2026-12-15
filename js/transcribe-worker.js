// Speech recognition inside the browser (Whisper models run by Transformers.js), in a worker so editing stays
// smooth. The recognizer is downloaded once and cached by the browser; the audio never leaves the computer.
const TF_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js";

let tf = null;
let asr = null;
let multilingual = false;

/** a failed download says so in plain words (the details stay in the console) */
const DOWNLOAD = "The speech recognizer couldn't be downloaded. Check the internet connection and try again.";
const plain = (err) => { const s = String(err?.message || err); return /fetch|network|load failed|locate file|404|503/i.test(s) ? DOWNLOAD : s; };

/**
 * Which language a piece of sound is in: the recognizer's own first guess, {code: how sure}, best five. The library has
 * no language detection: when it isn't told the language it takes English, and any other language comes out as made-up
 * English. So it's always told.
 */
async function guessLanguage(audio) {
  const g = asr.model.generation_config;
  const { input_features } = await asr.processor(audio);
  const start = new tf.Tensor("int64", BigInt64Array.of(BigInt(g.decoder_start_token_id)), [1, 1]);
  const { logits } = await asr.model({ input_features, decoder_input_ids: start });
  const row = logits.data.subarray(logits.data.length - logits.dims.at(-1));
  const L = Object.entries(g.lang_to_id).map(([token, id]) => [token.replace(/[<|>]/g, ""), Number(row[id])]);
  const top = Math.max(...L.map((x) => x[1]));
  const p = L.map(([code, v]) => [code, Math.exp(v - top)]), sum = p.reduce((s, x) => s + x[1], 0);
  return Object.fromEntries(p.map(([code, v]) => [code, v / sum]).sort((a, b) => b[1] - a[1]).slice(0, 5));
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "load") {
      try { tf = await import(TF_URL); } catch (err) { console.warn(err); throw new Error(DOWNLOAD); }
      const { pipeline, env } = tf;
      env.allowLocalModels = false;
      // download progress over all files; "downloaded" once every file has arrived (the recognizer then still
      // needs a moment to start, which used to look like a stuck download)
      const files = new Map();
      let t0 = 0, sent = false;
      const sums = () => { let l = 0, t = 0; for (const f of files.values()) { l += f.loaded; t += f.total; } return [l, t]; };
      const finished = () => {
        if (sent || !t0) return;
        const [, t] = sums();
        if (t < 5e6 || ![...files.values()].every((f) => f.done)) return;
        sent = true;
        self.postMessage({ type: "downloaded", ms: Math.round(performance.now() - t0), bytes: t });
      };
      const progress = (p) => {
        if (!p.file) return;
        if (p.status === "initiate" && !files.has(p.file)) files.set(p.file, { loaded: 0, total: 0, done: false });
        else if (p.status === "progress") {
          t0 ||= performance.now();
          files.set(p.file, { loaded: p.loaded || 0, total: p.total || 0, done: false });
          const [l, t] = sums();
          self.postMessage({ type: "download", loaded: l, total: t });
        } else if (p.status === "done") {
          const f = files.get(p.file) || { loaded: 0, total: 0 };
          files.set(p.file, { ...f, loaded: f.total || f.loaded, done: true });
          finished();
        }
      };
      multilingual = !m.model.includes(".en");
      try {
        asr = await pipeline("automatic-speech-recognition", m.model, { device: m.device, dtype: m.dtype, progress_callback: progress });
      } catch (err) {
        if (m.device === "wasm") throw err;
        self.postMessage({ type: "note", message: "The graphics card couldn't be used here, so the processor does the work (slower).", detail: String(err?.message || err).slice(0, 200) });
        asr = await pipeline("automatic-speech-recognition", m.model, { device: "wasm", dtype: "q8", progress_callback: progress });
      }
      for (const f of files.values()) f.done = true;
      finished();
      self.postMessage({ type: "ready" });
      return;
    }
    if (m.type === "language") {
      self.postMessage({ type: "result", id: m.id, guess: multilingual ? await guessLanguage(m.audio) : { en: 1 } });
      return;
    }
    if (m.type === "run") {
      const opts = { return_timestamps: "word" };
      if (multilingual) { opts.task = "transcribe"; opts.language = m.language; }
      const out = await asr(m.audio, opts);
      self.postMessage({ type: "result", id: m.id, chunks: out.chunks || [], text: out.text || "" });
    }
  } catch (err) {
    console.warn(err);
    self.postMessage({ type: "error", id: m.id, message: plain(err) });
  }
};
