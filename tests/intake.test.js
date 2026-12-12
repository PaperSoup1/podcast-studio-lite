import { assert, assertEquals } from "jsr:@std/assert@1";
import { isJunk, personFromName, takeKey, personNames, planTracks, episodesOf, isMixName, personFolders } from "../js/intake.js";

const RV = (who, kind, id) => `app_${who}_raw-${kind === "audio" ? "audio" : "video-cfr"}_sam_porter's room_${id}.${kind === "audio" ? "wav" : "mp4"}`;

Deno.test("system leftovers are not recordings", () => {
  for (const n of ["._app_sam_raw-audio.wav", ".DS_Store", "Thumbs.db", "desktop.ini", "~$notes.docx"]) assert(isJunk(n), n);
  assert(isJunk("a.wav", "/x/__MACOSX/a.wav"));
  for (const n of ["sam_mic.wav", "Jo Lane.mp4", "C0001.MP4"]) assert(!isJunk(n), n);
});

Deno.test("names from file names: apps, people, cameras and recorders", () => {
  assertEquals(personFromName(RV("sam", "audio", 4888)), "sam");
  assertEquals(personFromName(RV("jo_lane", "video", 2700)), "jo lane");
  assertEquals(personFromName("sam_mic.wav"), "sam");
  assertEquals(personFromName("Sam Porter.wav"), "Sam Porter");
  assertEquals(personFromName("EP12 - Sam.wav"), "Sam");
  assertEquals(personFromName("audioSamPorter11234567.m4a"), "Sam Porter");
  for (const n of ["IMG_1234.MOV", "C0001.MP4", "REC0001_Tr1.WAV", "GX010123.MP4", "DSC_0042.MOV", "video1234567.mp4"]) assertEquals(personFromName(n), "", n);
  assert(isMixName("REC0001_LR.WAV"));
  assert(!isMixName("sam_stereo.wav"));
});

Deno.test("audio and video of one take share a key; other takes don't", () => {
  assertEquals(takeKey(RV("sam", "audio", 4888)), takeKey(RV("sam", "video", 4888)));
  assert(takeKey(RV("sam", "audio", 4888)) !== takeKey(RV("sam", "audio", 8468)));
  assertEquals(takeKey("sam_mic.wav"), takeKey("sam_video.mp4"));
});

Deno.test("a show name in front of every file is left out of the names; typed names win", () => {
  assertEquals(personNames([{ name: "Deep Dive Sam.wav" }, { name: "Deep Dive Jo.wav" }]), ["Sam", "Jo"]);
  assertEquals(personNames([{ name: "sam take 1.wav" }, { name: "sam take 2.wav" }]), ["Sam", "Sam"]);
  assertEquals(personNames([{ name: "a.wav", person: "Maya" }, { name: "kai_mic.wav" }]), ["Maya", "Kai"]);
});

Deno.test("a host whose recording restarted: the two takes go in one lane, each take's video with its audio", () => {
  const media = [
    { id: "a1", kind: "audio", name: RV("sam", "audio", 4888), duration: 1326.458 },
    { id: "a2", kind: "audio", name: RV("sam", "audio", 8468), duration: 969.542 },
    { id: "a3", kind: "audio", name: RV("jo_lane", "audio", 2700), duration: 2332.458 },
    { id: "v1", kind: "video", name: RV("sam", "video", 4888), duration: 1326.459 },
    { id: "v2", kind: "video", name: RV("sam", "video", 8468), duration: 969.542 },
    { id: "v3", kind: "video", name: RV("jo_lane", "video", 2700), duration: 2332.459 },
  ];
  const p = planTracks(media);
  assertEquals(p.people.map((x) => x.name), ["Sam", "Jo Lane"]);
  assertEquals(p.mics, [{ pi: 0, parts: ["a1", "a2"], takes: true }, { pi: 1, parts: ["a3"], takes: false }]);
  assertEquals(p.pairs, { v1: "a1", v2: "a2", v3: "a3" });
  assertEquals(p.cams.map((c) => [c.id, c.group]), [["v1", "0"], ["v2", "0"], ["v3", "1"]]);
  assertEquals(p.notes, [{ kind: "takes", pi: 0, n: 2 }]);
});

Deno.test("two people with a camera and a mic each: nothing joined, cameras not tied to their mics", () => {
  const p = planTracks([
    { id: "v0", kind: "video", name: "sam_video.mp4", duration: 47.57 },
    { id: "v1", kind: "video", name: "alex_video.mp4", duration: 42.9 },
    { id: "a0", kind: "audio", name: "sam_mic.wav", duration: 46.08 },
    { id: "a1", kind: "audio", name: "alex_mic.wav", duration: 46.08 },
  ]);
  assertEquals(p.people.map((x) => x.name), ["Sam", "Alex"]);
  assertEquals(p.mics, [{ pi: 0, parts: ["a0"], takes: false }, { pi: 1, parts: ["a1"], takes: false }]);
  assertEquals(p.pairs, {});
  assertEquals(p.cams.map((c) => c.group), ["0", "1"]);
});

Deno.test("unnamed camera and recorder files: same length first, then in order", () => {
  // two phones, each filming and recording one person (video + its own audio file of the same length)
  const a = planTracks([
    { id: "v1", kind: "video", name: "IMG_1001.MOV", duration: 600 },
    { id: "v2", kind: "video", name: "IMG_1002.MOV", duration: 612 },
    { id: "a1", kind: "audio", name: "REC_0002.m4a", duration: 612.1 },
    { id: "a2", kind: "audio", name: "REC_0001.m4a", duration: 600.05 },
  ]);
  assertEquals(a.people.map((x) => x.name), ["Person 1", "Person 2"]);
  assertEquals(a.mics, [{ pi: 0, parts: ["a2"], takes: false }, { pi: 1, parts: ["a1"], takes: false }]);
  // one camera and one recorder started at different moments: one person, the camera's own sound unused
  const b = planTracks([{ id: "v", kind: "video", name: "C0001.MP4", duration: 1830 }, { id: "a", kind: "audio", name: "REC0001_Tr1.WAV", duration: 1802 }]);
  assertEquals(b.people.length, 1);
  assertEquals(b.mics, [{ pi: 0, parts: ["a"], takes: false }]);
});

Deno.test("a mix of everyone is left out next to the separate mics; backups running alongside stay lanes of their own", () => {
  const z = planTracks([
    { id: "t1", kind: "audio", name: "REC0001_Tr1.WAV", duration: 1800 },
    { id: "t2", kind: "audio", name: "REC0001_Tr2.WAV", duration: 1800 },
    { id: "lr", kind: "audio", name: "REC0001_LR.WAV", duration: 1800 },
  ]);
  assertEquals(z.left, [{ id: "lr", why: "mix" }]);
  assertEquals(z.mics.length, 2);
  const b = planTracks([
    { id: "h1", kind: "audio", name: "sam_main.wav", duration: 2332 },
    { id: "h2", kind: "audio", name: "sam_backup.wav", duration: 2331 },
    { id: "j", kind: "audio", name: "jo.wav", duration: 2332 },
  ]);
  assertEquals(b.people.map((x) => x.name), ["Sam", "Jo"]);
  assertEquals(b.mics, [{ pi: 0, parts: ["h1"], takes: false }, { pi: 0, parts: ["h2"], takes: false }, { pi: 1, parts: ["j"], takes: false }]);
});

Deno.test("videos only, one person's in two takes: one lane of takes, sound from the videos", () => {
  const p = planTracks([
    { id: "h1", kind: "video", name: "sam part one.mp4", duration: 1300 },
    { id: "h2", kind: "video", name: "sam part two.mp4", duration: 1000 },
    { id: "j", kind: "video", name: "jo.mp4", duration: 2340 },
  ]);
  assertEquals(p.people.map((x) => x.name), ["Sam", "Jo"]);
  assertEquals(p.mics, [{ pi: 0, parts: ["h1", "h2"], takes: true }, { pi: 1, parts: ["j"], takes: false }]);
  assertEquals(p.cams.map((c) => c.group), ["0", "0", "1"]);
});

Deno.test("several episodes in one drop are told apart; one episode in two folders is not", () => {
  const ep = (d, n) => [{ path: `/all/${d}/${n}_a.wav`, kind: "audio" }, { path: `/all/${d}/${n}_v.mp4`, kind: "video" }];
  const g = episodesOf([...ep("Kai Moss", "kai"), ...ep("Jo Lane", "jo"), { path: "/all/readme.txt", kind: "log" }]);
  assertEquals(g.map((x) => x.dir), ["/all/Jo Lane", "/all/Kai Moss"]);
  assertEquals(episodesOf([{ path: "/ep/audio/a.wav", kind: "audio" }, { path: "/ep/audio/b.wav", kind: "audio" }, { path: "/ep/video/a.mp4", kind: "video" }, { path: "/ep/video/b.mp4", kind: "video" }]), null);
  assertEquals(episodesOf(ep("Jo Lane", "jo")), null);
  assertEquals(episodesOf([{ path: "a.wav", kind: "audio" }, { path: "b.mp4", kind: "video" }]), null);
});

Deno.test("intake: one folder per person is one episode, and names the camera files in it", () => {
  const items = [
    { path: "/Ep 4/Sam/IMG_0001.MOV", kind: "video" }, { path: "/Ep 4/Sam/REC0001.WAV", kind: "audio" },
    { path: "/Ep 4/Alex Kim/C0001.MP4", kind: "video" }, { path: "/Ep 4/Alex Kim/REC0002.WAV", kind: "audio" },
    { path: "/Ep 4/captions.srt", kind: "subs" },
  ];
  assertEquals(episodesOf(items), null);
  const f = personFolders(items);
  assertEquals([...f.values()], ["Sam", "Sam", "Alex Kim", "Alex Kim"]);
  // named files keep their own names; the folder only fills in for the unnamed ones
  const mixed = [{ path: "/E/Sam/sam_raw.wav", kind: "audio" }, { path: "/E/Sam/IMG_1.MOV", kind: "video" }, { path: "/E/Jo/jo.wav", kind: "audio" }];
  assertEquals([...personFolders(mixed).entries()].map(([x, n]) => [x.path, n]), [["/E/Sam/IMG_1.MOV", "Sam"]]);
  // not one folder per person: an audio / video split, two people in one folder, the same host in every episode
  assertEquals(personFolders([{ path: "/E/audio/a.wav", kind: "audio" }, { path: "/E/video/a.mp4", kind: "video" }]), null);
  assertEquals(personFolders([{ path: "/E/1/sam.wav", kind: "audio" }, { path: "/E/1/jo.wav", kind: "audio" }, { path: "/E/2/sam.wav", kind: "audio" }]), null);
  const solo = [{ path: "/S/Ep1/host.wav", kind: "audio" }, { path: "/S/Ep1/host.mp4", kind: "video" }, { path: "/S/Ep2/host.wav", kind: "audio" }, { path: "/S/Ep2/host.mp4", kind: "video" }];
  assertEquals(personFolders(solo), null);
  assertEquals(episodesOf(solo).map((g) => g.dir), ["/S/Ep1", "/S/Ep2"]);
});

Deno.test("intake: takes are numbered in file-name order, whatever order they were dropped in", () => {
  const p = planTracks([
    { id: "a2", kind: "audio", name: "show_sam_raw-audio_take_8468.wav", duration: 969.5 },
    { id: "j", kind: "audio", name: "show_jo_raw-audio_take_2700.wav", duration: 2332.5 },
    { id: "v2", kind: "video", name: "show_sam_raw-video_take_8468.mp4", duration: 969.5 },
    { id: "a1", kind: "audio", name: "show_sam_raw-audio_take_4888.wav", duration: 1326.5 },
    { id: "v1", kind: "video", name: "show_sam_raw-video_take_4888.mp4", duration: 1326.5 },
  ]);
  const sam = p.people.findIndex((x) => x.name === "Sam");
  assertEquals(p.mics.find((m) => m.pi === sam).parts, ["a1", "a2"]);
  assertEquals(p.cams.filter((c) => c.pi === sam).map((c) => c.id), ["v1", "v2"]);
});

Deno.test("intake: unnamed files of one length pair up in name order, whatever order they were dropped in", () => {
  const p = planTracks([
    { id: "t2", kind: "audio", name: "REC0001_Tr2.WAV", duration: 46 },
    { id: "c2", kind: "video", name: "C0002.MP4", duration: 46 },
    { id: "t1", kind: "audio", name: "REC0001_Tr1.WAV", duration: 46 },
    { id: "c1", kind: "video", name: "C0001.MP4", duration: 46 },
  ]);
  assertEquals(p.pairs, { c1: "t1", c2: "t2" });
  assertEquals(p.people.map((x) => x.name), ["Person 1", "Person 2"]);
});

Deno.test("intake: extra words in a file name don't make a new person; typed names are kept", () => {
  assertEquals(personNames([{ name: "sam_mic.wav" }, { name: "sam_early.mp4" }, { name: "alex_late.mp4" }, { name: "alex_mic.wav" }]), ["Sam", "Sam", "Alex", "Alex"]);
  assertEquals(personNames([{ name: "sam.wav" }, { name: "sam_porter_cam.mp4" }, { name: "jo.wav" }]), ["Sam", "Sam", "Jo"]);
  // a file naming two people belongs to neither
  assertEquals(personNames([{ name: "sam.wav" }, { name: "alex.wav" }, { name: "sam_alex_talk.mp4" }]), ["Sam", "Alex", "Sam Alex Talk"]);
  // typed by someone: stays
  assertEquals(personNames([{ name: "sam.wav" }, { name: "x.mp4", person: "Sam Early" }]), ["Sam", "Sam Early"]);
  const p = planTracks([
    { id: "sm", kind: "audio", name: "sam_mic.wav", duration: 46.1 }, { id: "am", kind: "audio", name: "alex_mic.wav", duration: 46.1 },
    { id: "se", kind: "video", name: "sam_early.mp4", duration: 47.6 }, { id: "al", kind: "video", name: "alex_late.mp4", duration: 42.9 },
  ]);
  assertEquals(p.people.map((x) => x.name), ["Sam", "Alex"]);
  assertEquals(p.mics.map((m) => m.parts), [["sm"], ["am"]]);
  assertEquals(p.cams.map((c) => [c.id, c.pi]), [["se", 0], ["al", 1]]);
});

Deno.test("intake: the whole session restarted (everyone has two takes): takes for everyone, not mics side by side", () => {
  const files = [
    { id: "a1", kind: "audio", name: "app_sam_raw-audio_room_11.wav", duration: 1326.4 }, { id: "a2", kind: "audio", name: "app_sam_raw-audio_room_12.wav", duration: 969.5 },
    { id: "b1", kind: "audio", name: "app_jo_raw-audio_room_21.wav", duration: 1326.1 }, { id: "b2", kind: "audio", name: "app_jo_raw-audio_room_22.wav", duration: 969.9 },
    { id: "v1", kind: "video", name: "app_sam_raw-video_room_11.mp4", duration: 1326.4 }, { id: "v2", kind: "video", name: "app_sam_raw-video_room_12.mp4", duration: 969.5 },
  ];
  const p = planTracks(files);
  assertEquals(p.mics, [{ pi: 0, parts: ["a1", "a2"], takes: true }, { pi: 1, parts: ["b1", "b2"], takes: true }]);
  assertEquals(p.cams.map((c) => c.group), ["0", "0"]);
  // a main and a backup recorder each, running together: not takes
  const backup = planTracks([
    { id: "a1", kind: "audio", name: "sam_main.wav", duration: 1800 }, { id: "a2", kind: "audio", name: "sam_backup.wav", duration: 1799 },
    { id: "b1", kind: "audio", name: "jo_main.wav", duration: 1800 }, { id: "b2", kind: "audio", name: "jo_backup.wav", duration: 1798 },
  ]);
  assertEquals(backup.mics.every((m) => !m.takes), true);
  assertEquals(backup.mics.length, 4);
});

Deno.test("intake: the transcript's length tells takes from recordings running together", () => {
  const solo = [{ id: "a", kind: "audio", name: "sam 1.wav", duration: 1200 }, { id: "b", kind: "audio", name: "sam 2.wav", duration: 1195 }];
  // two files of nearly one length, nobody else: running together, unless the transcript runs as long as both
  assertEquals(planTracks(solo).mics.length, 2);
  assertEquals(planTracks(solo, { session: 2380 }).mics, [{ pi: 0, parts: ["a", "b"], takes: true }]);
  assertEquals(planTracks(solo, { session: 1201 }).mics.length, 2);
});
