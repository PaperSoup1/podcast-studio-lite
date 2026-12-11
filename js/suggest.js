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

export const REASON_LABEL = {
  filler: "um / uh", "you know": "“you know”", "you know?": "“you know?”", "i mean": "“I mean”", like: "“like”",
  basically: "“basically”", actually: "“actually”", hedge: "“kind of / sort of”", repeat: "repeated word", stutter: "stutter",
  "lead-in": "lead-in (“so…”, “well…”)", backchannel: "listener noise (“yeah”, “right”)", pause: "long pause",
};
/** how sure we are it should go (0..1): only used to order the review list */
const PRIOR = { filler: 0.9, stutter: 0.85, repeat: 0.75, "you know": 0.6, "you know?": 0.35, "i mean": 0.45, like: 0.35, basically: 0.3,
  actually: 0.2, hedge: 0.25, "lead-in": 0.25, backchannel: 0.5, pause: 0.6 };

const endsSentence = (w) => /[.!?]["')\]]*$/.test(w);
const endsComma = (w) => /[,;:—–-]["')\]]*$/.test(w) && !/[.!?]$/.test(w);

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
    if (FILLERS.has(n)) { add("filler", i, i); used[i] = 1; continue; }
    if (/[a-z]-$/.test(w.toLowerCase()) || /^(\w{1,3})-\1/i.test(n)) { add("stutter", i, i); used[i] = 1; continue; }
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
      if (words[i + L].s - words[i + L - 1].e > 1.2) break;           // far apart = not a stumble
      let anyUsed = false;
      for (let k = i; k < i + L; k++) if (used[k]) anyUsed = true;
      if (!anyUsed) { add("repeat", i, i + L - 1, { x: L }); for (let k = i; k < i + L; k++) used[k] = 1; }
      i += L - 1;
      break;
    }
  }
  // listener noises: a lone "yeah" / "right" from the other person while someone is talking
  for (let i = 0; i < words.length; i++) {
    if (!BACKCHANNEL.has(N[i]) || used[i]) continue;
    let j = i;
    while (j + 1 < words.length && BACKCHANNEL.has(N[j + 1]) && words[j + 1].spk === words[i].spk && j - i < 2) j++;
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
