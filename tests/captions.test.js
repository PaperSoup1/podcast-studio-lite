import { assertEquals } from "jsr:@std/assert@1";
import { gap, joinWords, dispLen, baseDir, visualOrder, dirMark, captionGroups, wrapLines } from "../js/captions.js";

Deno.test("words join with spaces, except inside Chinese / Japanese / Thai and before CJK punctuation", () => {
  assertEquals(joinWords(["hello", "world"]), "hello world");
  assertEquals(joinWords(["我", "觉得", "this", "podcast", "很", "好", "。"]), "我觉得 this podcast 很好。");
  assertEquals(joinWords(["今日", "は", "いい", "天気"]), "今日はいい天気");
  assertEquals(joinWords(["สวัสดี", "ครับ"]), "สวัสดีครับ");
  assertEquals(joinWords(["مرحبا", "بكم"]), "مرحبا بكم");
  assertEquals(gap(null, "a"), "");
});

Deno.test("Chinese / Japanese / Korean characters count double for line length", () => {
  assertEquals(dispLen("hello"), 5);
  assertEquals(dispLen("你好"), 4);
  assertEquals(dispLen("안녕"), 4);
  assertEquals(dispLen("مرحبا"), 5);
});

Deno.test("a line reads in its sentence's direction", () => {
  assertEquals(baseDir("We said مرحبا كيف حالك to everyone".split(" ")), "ltr");
  assertEquals(baseDir("هذا البودكاست great show جدا".split(" ")), "rtl");
  assertEquals(baseDir(["42", "%"]), "ltr");
  assertEquals(baseDir(["שלום", "OK"]), "rtl");     // tie -> the first word's
});

Deno.test("word order on screen: right-to-left runs reversed (word-level bidi)", () => {
  const ar = ["هذا", "البودكاست", "رائع", "جدا"];
  assertEquals(visualOrder(ar, "rtl"), [3, 2, 1, 0]);
  // English sentence with Arabic inside: WE SAID [حالك كيف مرحبا] TO EVERYONE
  assertEquals(visualOrder(["WE", "SAID", "مرحبا", "كيف", "حالك", "TO", "EVERYONE"], "ltr"), [0, 1, 4, 3, 2, 5, 6]);
  // Arabic sentence with English inside: جدا [GREAT SHOW] البودكاست هذا (right to left)
  assertEquals(visualOrder(["هذا", "البودكاست", "GREAT", "SHOW", "جدا"], "rtl"), [4, 2, 3, 1, 0]);
  // a wrapped English line that starts with Arabic words stays left to right
  assertEquals(visualOrder(["مرحبا", "كيف", "حالك", "TO", "EVERYONE."], "ltr"), [2, 1, 0, 3, 4]);
  // a number between Arabic words keeps its place in the right-to-left flow
  assertEquals(visualOrder(["عندي", "25", "سنة"], "rtl"), [2, 1, 0]);
  // English only: unchanged
  assertEquals(visualOrder(["one", "two", "three"], "ltr"), [0, 1, 2]);
});

Deno.test("direction marks only on lines with right-to-left words", () => {
  assertEquals(dirMark(["hello", "world"], ["hello", "world"]), "");
  assertEquals(dirMark(["مرحبا", "TO"], "WE SAID مرحبا TO EVERYONE".split(" ")), "‎");
  assertEquals(dirMark(["هذا", "GREAT"], "هذا البودكاست GREAT جدا".split(" ")), "‏");
});

Deno.test("caption groups: a Chinese line breaks by width, an English one exactly as before", () => {
  const mk = (ws) => ws.map((w, k) => ({ w, s: k * 0.3, e: k * 0.3 + 0.25, spk: 0 }));
  const zh = mk("我 们 今 天 要 讨 论 的 是 一 个 非 常 重 要 的 问 题".split(" "));
  const g = captionGroups(zh, null, null, null, { maxChars: 32, lines: 1, maxDur: 99 });
  assertEquals(g.map((x) => x.items.length), [16, 2]);                     // 16 characters x 2 = 32 Latin letters
  const en = mk("the quick brown fox jumps over the lazy dog and keeps on running far away".split(" "));
  const ge = captionGroups(en, null, null, null, { maxChars: 32, lines: 1, maxDur: 99 });
  assertEquals(ge.map((x) => x.items.map((i) => i.text).join(" ")), ["the quick brown fox jumps over", "the lazy dog and keeps on", "running far away"]);
  assertEquals(wrapLines(en.slice(0, 6).map((w, i) => ({ text: w.w, i })), 16, 2).map((l) => l.length), [3, 3]);
});
