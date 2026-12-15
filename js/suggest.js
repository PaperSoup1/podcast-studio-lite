// Spots worth a look: fillers, "you know", repeats, stutters, long pauses ... Nothing is cut automatically:
// the editor decides (cut / keep), and every decision is kept in the project file.
// Reason names are stable ids: they are stored in project files, so don't rename them.
import { normWord, r3 } from "./util.js";

const FILLERS = new Set(["um", "uh", "umm", "uhh", "uhm", "erm", "er", "ah", "ahh", "hmm", "hm", "mm", "mmm", "eh"]);
const BACKCHANNEL = new Set(["yeah", "yes", "right", "okay", "ok", "mm-hmm", "mhm", "uh-huh", "wow", "sure", "exactly", "totally",
  "absolutely", "true", "nice", "cool", "gotcha", "yep", "yup", "correct", "definitely", "interesting", "oh", "really"]);
const QUOTATIVE = new Set(["was", "i'm", "im", "he's", "she's", "they're", "we're", "were", "be", "is", "it's", "you're", "just", "feel", "looks", "look", "seems", "sounds", "something", "anything", "nothing", "things", "would", "don't", "didn't"]);
const YOUKNOW_REAL = new Set(["do", "did", "if", "don't", "didn't", "would", "when", "what", "as", "that", "how", "whether", "because", "cause", "'cause", "will", "can", "could", "should", "might"]);
const NUMWORDS = new Set(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "twenty", "thirty", "forty", "fifty", "hundred", "thousand", "million", "billion", "a", "half"]);

// ---------------------------------------------------------------- Russian
// The words tell the language by themselves (Cyrillic letters), so a Russian guest in an English show works too.
/** sounds of hesitation: э, эээ, э-э, эм, ммм, хм, гм, ааа ("а" alone is a real word: "and / but") */
const FILLER_RU = /^(?:э+(?:-э+)*м*|м{2,}|м(?:-м)+|[хг]м+|а{2,}|а(?:-а)+)$/;
/** words said to fill time. Each is also a real word, so it only counts where it's set apart: "apart" = a comma, a pause or
 *  the start of a sentence before it and a comma or a pause after it; "any" = anywhere, unless one of the words given
 *  comes next ("как бы не опоздать") or before ("можно так сказать") */
const PHRASES_RU = [
  [["как", "бы"], "any", ["то", "не", "ни", "мне", "нам", "я", "мы", "он", "она", "они", "вы", "ты", "это", "хорошо", "хотелось"], []],
  [["так", "сказать"], "any", [], ["можно", "нельзя", "могу", "можете", "хочу", "хотел", "хотела", "надо", "бы"]],
  [["это", "самое"], "apart"], [["короче", "говоря"], "apart"], [["в", "общем"], "apart"],
  [["в", "общем-то"], "apart"], [["ну", "вот"], "apart"], [["ну"], "apart"], [["вот"], "apart"], [["короче"], "apart"], [["типа"], "apart"],
  [["значит"], "apart"], [["слушай"], "apart"], [["знаешь"], "apart"], [["знаете"], "apart"], [["понимаешь"], "apart"], [["понимаете"], "apart"],
];
const PHRASE_MAX = 2;
const BACKCHANNEL_RU = new Set(["да", "ага", "угу", "так", "нет", "конечно", "понятно", "ясно", "точно", "хорошо", "правда", "именно", "верно", "ладно",
  "окей", "ок", "отлично", "класс", "здорово", "круто", "ух", "ого", "ой", "согласен", "согласна", "интересно", "действительно"]);
/** said twice on purpose ("да, да", "очень-очень"), not a stumble */
const TWICE_RU = new Set(["да", "нет", "очень", "так", "ну", "вот", "еле", "чуть", "много", "мало", "долго", "далеко", "давно", "быстро", "пока", "ха", "ой", "всё", "все", "стоп", "тихо"]);

export const REASON_LABEL = {
  filler: "um / uh", "you know": "“you know”", "you know?": "“you know?”", "i mean": "“I mean”", like: "“like”",
  basically: "“basically”", actually: "“actually”", hedge: "“kind of / sort of”", repeat: "repeated word", stutter: "stutter",
  "lead-in": "lead-in (“so…”, “well…”)", backchannel: "listener noise (“yeah”, “right”)", pause: "long pause",
  phrase: "filler phrase",
};
/** how sure we are it should go (0..1): only used to order the review list */
const PRIOR = { filler: 0.9, stutter: 0.85, repeat: 0.75, "you know": 0.6, "you know?": 0.35, "i mean": 0.45, like: 0.35, basically: 0.3,
  actually: 0.2, hedge: 0.25, "lead-in": 0.25, backchannel: 0.5, pause: 0.6, phrase: 0.35 };

const endsSentence = (w) => /[.!?]["')\]]*$/.test(w);
const endsComma = (w) => /[,;:—–-]["')\]]*$/.test(w) && !/[.!?]$/.test(w);

/** "п-п-понял", "по-посмотрим": a start said more than once, then the word ("да-да", "еле-еле" are words of their own) */
function stutterRu(n) {
  const m = /^([а-яё]{1,3})-\1/.exec(n);
  return !!m && n !== `${m[1]}-${m[1]}`;
}

/** how many words from i on are one of the Russian filler phrases, set apart the way that phrase needs (0 = none) */
function phraseRu(words, N, i, sentStart) {
  if (!/^[а-яё]/.test(N[i])) return 0;
  for (let len = PHRASE_MAX; len >= 1; len--) {
    for (const [ws, how, notNext, notPrev] of PHRASES_RU) {
      if (ws.length !== len || i + len > N.length || ws.some((x, k) => N[i + k] !== x)) continue;
      const last = words[i + len - 1], next = words[i + len], prev = words[i - 1];
      if (ws.some((_, k) => k && (words[i + k].s - words[i + k - 1].e > 0.5 || endsSentence(words[i + k - 1].w)))) continue;
      if (how === "any") { if (!notNext.includes(N[i + len]) && !notPrev.includes(N[i - 1])) return len; continue; }
      const before = sentStart || !prev || endsComma(prev.w) || words[i].s - prev.e > 0.35;
      const after = !next || /[,;:—–…-]["»”)]*$/.test(last.w) || next.s - last.e > 0.35;
      if (before && after) return len;
    }
  }
  return 0;
}

/**
 * @param words [{w,s,e,spk}]
 * @param tkey  transcript key (part of the stable id)
 * -> [{sid, reason, i0, i1, a, b, prior}]
 */
export function findSuggestions(words, tkey, { pauseMin = 1.0 } = {}) {
  const N = words.map((x) => normWord(x.w));
  const out = [];
  const add = (reason, i0, i1, extra = {}) => {
    out.push({ sid: `${tkey}:${reason}:${i0}-${i1}`, reason, i0, i1, a: words[i0].s, b: words[i1].e, prior: PRIOR[reason] ?? 0.3, ...extra });
  };
  const used = new Uint8Array(words.length);
  for (let i = 0; i < words.length; i++) {
    const n = N[i], w = words[i].w;
    const prevW = i > 0 ? words[i - 1].w : "", prevN = i > 0 ? N[i - 1] : "";
    const nextN = i + 1 < N.length ? N[i + 1] : "";
    const sentStart = i === 0 || endsSentence(prevW) || words[i].s - words[i - 1].e > 0.8;
    if (!n) continue;
    if (FILLERS.has(n) || FILLER_RU.test(n)) { add("filler", i, i); used[i] = 1; continue; }
    if (/[a-zа-яё]-$/.test(w.toLowerCase()) || /^(\w{1,3})-\1/i.test(n) || stutterRu(n)) { add("stutter", i, i); used[i] = 1; continue; }
    const ph = phraseRu(words, N, i, sentStart);
    if (ph) { add("phrase", i, i + ph - 1); for (let k = i; k < i + ph; k++) used[k] = 1; i += ph - 1; continue; }
    if (n === "you" && nextN === "know" && !YOUKNOW_REAL.has(prevN)) {
      const q = /\?/.test(words[i + 1].w);
      if (!(nextN === "know" && i + 2 < N.length && ["what", "how", "that", "why", "who", "when", "where", "if", "the", "about"].includes(N[i + 2]) && !endsComma(words[i + 1].w))) {
        add(q ? "you know?" : "you know", i, i + 1); used[i] = used[i + 1] = 1; i++; continue;
      }
    }
    if (n === "i" && nextN === "mean" && (endsComma(words[i + 1].w) || sentStart)) { add("i mean", i, i + 1); used[i] = used[i + 1] = 1; i++; continue; }
    if ((n === "kind" || n === "sort") && nextN === "of") { add("hedge", i, i + 1); used[i] = used[i + 1] = 1; i++; continue; }
    if (n === "like") {
      const nextNum = /\d/.test(nextN) || NUMWORDS.has(nextN);
      const quoting = QUOTATIVE.has(prevN);
      const loose = endsComma(w) || endsComma(prevW) || sentStart || FILLERS.has(prevN) || FILLERS.has(nextN);
      if (!nextNum && (endsComma(w) || (!quoting && loose))) { add("like", i, i); used[i] = 1; continue; }
    }
    if ((n === "basically" || n === "actually") && (endsComma(w) || endsComma(prevW) || sentStart)) { add(n, i, i); used[i] = 1; continue; }
    if (sentStart && ["so", "well", "and", "but"].includes(n) && endsComma(w)) { add("lead-in", i, i); used[i] = 1; continue; }
  }
  // repeats: "the the", "I think I think" (the first copy is the one to cut)
  for (let i = 0; i < words.length; i++) {
    for (const L of [3, 2, 1]) {
      if (i + 2 * L > words.length) continue;
      let same = true;
      for (let k = 0; k < L; k++) if (!N[i + k] || N[i + k] !== N[i + L + k]) { same = false; break; }
      if (!same) continue;
      if (L === 1 && ["that", "had", "is", "very", "bye", "no", "yeah", "so", "really", "ha", "go", "hey", "now", "do", "knock", "well"].includes(N[i])) break;
      if (L === 1 && TWICE_RU.has(N[i])) break;
      if (words[i + L].s - words[i + L - 1].e > 1.2) break;           // far apart = not a stumble
      let anyUsed = false;
      for (let k = i; k < i + L; k++) if (used[k]) anyUsed = true;
      if (!anyUsed) { add("repeat", i, i + L - 1, { x: L }); for (let k = i; k < i + L; k++) used[k] = 1; }
      i += L - 1;
      break;
    }
  }
  // listener noises: a lone "yeah" / "right" from the other person while someone is talking
  const noise = (n) => BACKCHANNEL.has(n) || BACKCHANNEL_RU.has(n);
  for (let i = 0; i < words.length; i++) {
    if (!noise(N[i]) || used[i]) continue;
    let j = i;
    while (j + 1 < words.length && noise(N[j + 1]) && words[j + 1].spk === words[i].spk && j - i < 2) j++;
    const p = words[i - 1], q = words[j + 1];
    if (p && q && p.spk !== undefined && p.spk === q.spk && words[i].spk !== p.spk) { add("backchannel", i, j); i = j; }
  }
  // long pauses (between words)
  for (let i = 0; i + 1 < words.length; i++) {
    const gap = words[i + 1].s - words[i].e;
    if (gap >= pauseMin) out.push({ sid: `${tkey}:pause:${i}-${i + 1}`, reason: "pause", i0: i, i1: i + 1, a: r3(words[i].e), b: r3(words[i + 1].s), gap: r3(gap), prior: Math.min(0.95, 0.4 + gap / 5) });
  }
  out.sort((p, q) => p.a - q.a);
  return out;
}
