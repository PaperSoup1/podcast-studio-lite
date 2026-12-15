import { assert, assertEquals } from "jsr:@std/assert@1";
import { AUTO, LANGUAGES, MODELS, LocalTranscriber, chunksToWords, defaultModel, languageChoices, languageName, languageOf, modelsFor, pickLanguage } from "../js/transcribe.js";

const W = (ws) => ws.map((w) => w.w).join("|");
const chunk = (text, a, b) => ({ text, timestamp: [a, b] });

Deno.test("languages: English first, then 'detect', then every other one by name, each once", () => {
  const L = languageChoices();
  assertEquals(L.slice(0, 2).map((l) => l.code), ["en", AUTO]);
  assertEquals(L.length, LANGUAGES.length + 1);
  assertEquals(new Set(L.map((l) => l.code)).size, L.length);
  assertEquals(L.find((l) => l.code === "ru").label, "Russian (русский)");
  const names = L.slice(2).map((l) => l.label);
  assertEquals(names, [...names].sort((a, b) => a.localeCompare(b, "en")));
  assertEquals(languageName("ru"), "Russian");
  assert(L.every((l) => l.label && l.label !== l.code), "every language has a name");
});

Deno.test("recognizers: English has its own, every other language (and 'detect') gets the ones that know many", () => {
  assert(modelsFor("en").every((m) => m.id.includes(".en_")));
  for (const l of ["ru", "es", AUTO]) assert(modelsFor(l).every((m) => !m.id.includes(".en_")), l);
  assertEquals(modelsFor("en").length + modelsFor("ru").length, MODELS.length);
  for (const l of ["en", "ru", AUTO]) assertEquals(modelsFor(l).filter((m) => m.def).length, 1);
  // outside English the small one makes too many mistakes to start with
  assert(defaultModel("ru").mb[0] > defaultModel("en").mb[0]);
});

Deno.test("the language of an automatic transcript, also of one made by an older version", () => {
  assertEquals(languageOf({ model: defaultModel("ru").id, language: "ru" }), "ru");
  assertEquals(languageOf({ model: "onnx-community/whisper-base.en_timestamped" }), "en");
  // (older versions didn't keep the language, and told the recognizer "English" when nothing was typed)
  assertEquals(languageOf({ model: "onnx-community/whisper-base_timestamped" }), AUTO);
  assertEquals(languageOf(null), null);
});

Deno.test("several guesses put together", () => {
  assertEquals(pickLanguage([{ ru: 0.5, uk: 0.45 }, { ru: 0.9, uk: 0.1 }])[0], "ru");
  assertEquals(pickLanguage([{ en: 0.6 }, { ru: 0.95 }, { ru: 0.9 }])[0], "ru");
  assertEquals(pickLanguage([]), null);
});

/** a transcriber with loudness curves only: [[a, b]] = where someone speaks */
function transcriber(sec, talk) {
  const env = new Float32Array(sec * 100).fill(0.0001);
  for (const [a, b] of talk) env.fill(0.1, a * 100, b * 100);
  const t = new LocalTranscriber({ mics: [], env, thr: 0.01, duration: sec });
  t.mix = (a, b) => Promise.resolve([a, b]);
  return t;
}

Deno.test("detecting the language: asks about the pieces with speech, until it's sure, and keeps the answer", async () => {
  const t = transcriber(120, [[40, 120]]), asked = [], heard = [], st = { language: AUTO };
  t.on("language", (l) => heard.push(l));
  const answers = [{ ru: 0.6, uk: 0.3 }, { ru: 0.99 }, { ru: 0.99 }, { ru: 0.99 }];
  const wins = [[0, 28, 0], [28, 56, 0.57], [56, 84, 1], [84, 112, 1], [112, 120, 1]];
  await t.findLanguage(wins, (type, audio) => { asked.push([type, audio[0]]); return Promise.resolve({ guess: answers[asked.length - 1] }); }, st);
  assertEquals(st.language, "ru");
  // the silent first piece isn't asked about; 0.6 and (0.6 + 0.99) / 2 aren't sure enough, the third makes it 0.86
  assertEquals(asked, [["language", 28], ["language", 56], ["language", 84]]);
  assertEquals(heard, [{ language: "ru", sure: 0.86, pieces: 3 }]);
});

Deno.test("detecting the language: stopped in between, nothing is decided", async () => {
  const t = transcriber(60, [[0, 60]]), st = { language: AUTO };
  await t.findLanguage([[0, 30, 1], [30, 60, 1]], () => { t.stop(); return Promise.resolve({ guess: { ru: 0.5 } }); }, st);
  assertEquals(st.language, AUTO);
});

Deno.test("words: one that starts without a space belongs to the word before it", () => {
  const ws = chunksToWords([chunk(" что", 0, 0.3), chunk("-то", 0.3, 0.5), chunk(" well", 1, 1.2), chunk("-known", 1.2, 1.6), chunk(" сайт", 2, 2.4), chunk(" ».", 2.4, 2.4)], 10, 30);
  assertEquals(W(ws), "что-то|well-known|сайт».");
  assertEquals([ws[0].s, ws[0].e, ws[1].s, ws[1].e], [10, 10.5, 11, 11.6]);
  // a dash between two words stays on its own, and so does the first word of a piece, with or without a space
  assertEquals(W(chunksToWords([chunk("Это", 0, 0.3), chunk(" —", 0.3, 0.4), chunk(" дом.", 0.4, 0.8)], 0, 30)), "Это|—|дом.");
  // Chinese, Japanese and Thai are written without spaces: every piece is a word
  assertEquals(W(chunksToWords([chunk("你好", 0, 0.4), chunk("世界", 0.4, 0.9)], 0, 30)), "你好|世界");
});

/** a stand-in for the recognizer's worker: answers like the real one and writes down what it was asked */
async function withWorker(answer, run) {
  const asked = [], Real = globalThis.Worker;
  globalThis.Worker = class {
    postMessage(m) {
      if (m.type !== "load") asked.push(`${m.type} ${m.language}`);
      const reply = m.type === "load" ? { type: "ready" } : { type: "result", id: m.id, ...answer(m, asked.length) };
      queueMicrotask(() => this.onmessage({ data: reply }));
    }
    terminate() {}
  };
  try { return { asked, out: await run() }; } finally { globalThis.Worker = Real; }
}
const audioOf = (t) => { t.mix = () => Promise.resolve(new Float32Array(16)); return t; };
const ended = (t) => new Promise((res) => { t.on("finished", (r) => res({ ...r, running: t.running })); t.on("failed", (e) => res({ failed: String(e.message), running: t.running })); });
const word = { chunks: [{ text: " да", timestamp: [0, 0.4] }] };

Deno.test("a whole run: the recognizer is told the language with every piece, and it's over when it says so", async () => {
  const st = {}, t = audioOf(transcriber(70, [[0, 70]]));
  const { asked, out } = await withWorker(() => word, async () => { const e = ended(t); t.start({ model: defaultModel("ru").id, language: "ru", state: st }); return await e; });
  assertEquals(new Set(asked), new Set(["run ru"]));
  assertEquals(out, { done: true, stopped: false, running: false });
  assertEquals([st.language, st.words.length], ["ru", asked.length]);
});

Deno.test("a whole run with 'detect': one question, then the answer goes with every piece; carrying on doesn't ask again", async () => {
  const st = {}, first = audioOf(transcriber(100, [[0, 100]]));
  const a = await withWorker((m, n) => { if (n === 2) first.stop(); return m.type === "language" ? { guess: { ru: 0.97 } } : word; }, async () => { const e = ended(first); first.start({ model: defaultModel(AUTO).id, language: AUTO, state: st }); return await e; });
  assertEquals(a.asked, ["language auto", "run ru"]);
  assertEquals(a.out, { done: false, stopped: true, running: false });
  const again = audioOf(transcriber(100, [[0, 100]]));
  const b = await withWorker(() => word, async () => { const e = ended(again); again.start({ model: st.model, language: languageOf(st), state: st }); return await e; });
  assertEquals(new Set(b.asked), new Set(["run ru"]));
  assertEquals([b.out.done, st.language], [true, "ru"]);
});

Deno.test("a run that goes wrong says so, and isn't running any more", async () => {
  const t = audioOf(transcriber(40, [[0, 40]]));
  const { out } = await withWorker(() => ({ type: "error", message: "no luck" }), async () => { const e = ended(t); t.start({ model: defaultModel("ru").id, language: "ru", state: {} }); return await e; });
  assertEquals(out, { failed: "no luck", running: false });
});
