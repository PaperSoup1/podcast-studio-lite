# Changelog

Podcast Studio Lite uses [semantic versioning](https://semver.org): the version is shown on the start screen, in
Settings and in Help, and written into every exported file.

## 1.2.0 (2026-12-12)

New
- Any number of people, cameras and mics. Drop every file of an episode, or the folder it's in, and the app works out
  who is who: from the file names, from a folder per person, or, for camera and recorder files with no names in
  them, by pairing files of the same length. Each name can still be changed before you start.
- Recordings that stopped and started again. When one person's recording is in several shorter files (takes), they
  go in one lane and each take is placed where it happened in the conversation, worked out from who speaks when and
  from the transcript. The app says where it put them, with Undo. A take's video moves with its sound, the camera
  shows each take while it runs, and between takes the picture goes to someone who is on camera. Right-click a take
  to move it, or to place the takes again.
- Side by side with more than two cameras: three in a row, four as a 2×2 grid, up to nine as a grid. The export
  matches the preview.
- Several episodes in one drop: the app asks which one to edit, or uses all the files together.
- When the whole session was stopped and started again (everyone's recording in takes), everyone's take 1 is placed
  together, then everyone's take 2, and so on, from all their sound at once.
- More file types: `.3gp` video; `.bwf`, `.aifc`, `.m4b` and `.weba` audio; `.sbv`, `.ass` and `.ssa` transcripts
  (`.ass` and `.ssa` bring the speakers' names).
- Transcripts from transcription tools: a `.json` transcript (lines or single words with their times, in seconds or
  milliseconds, with the speakers) keeps every word's own time, so cuts by text land on the words straight away. A
  `.txt` transcript with times in it ("Sam (00:01:23): …", "[00:01:23] Sam: …", a name and a time above each
  paragraph) works too. Of several transcripts, the one with the finest timing is used, and the first screen says
  which. A transcript can also be dropped on the editor later in any of these formats.

Better
- The hidden system files that external drives keep next to every file (`._name`, `.DS_Store`, `__MACOSX`) are
  skipped, and the first screen says how many.
- A recording of everyone mixed together (a recorder's stereo mix) is left out when the separate mics are there.
- Files that aren't recordings are left out with a note. A video the browser can't show is used for its sound when
  the sound can be read, and flagged when nothing can.
- The first screen sums up who's who ("Sam: camera + mic · Alex: 2 takes") and shows which audio goes with which
  video.
- The project is named after the folder the files came from.
- A file named with an extra word ("sam_early.mp4" next to "sam_mic.wav") belongs to the same person.
- Keys 5 and 6 pick the third and fourth person's camera.
- Moving a file in time accepts a time ("22:42.9") as well as milliseconds and seconds.
- The video export can be as sharp as the sharpest camera.
- Subtitle files read more reliably: files that lost their empty lines, times written without decimals
  ("00:00:03"), captions that roll (each line repeating the one before) and automatic captions with word times inside
  the lines. Speaker marks ("- ", ">>") are taken out of the text.
- With side by side, a short last row of cameras sits in the middle.
- Each person's name in the who's-who line on the first screen can be changed: it renames all of that person's
  files at once (the field next to a file still moves just that file to someone).
- The length of the transcript helps tell takes from recordings that ran at the same time.

Fixed
- Dropping the same files in another order to continue an edit could mix up which mic had which volume, offset and
  mutes.
- A take placed by its sound or turns could be pulled up to two seconds away from where it was found (towards the
  end of the transcript or the end of the take before). Now only a nudge of under half a second is made, and only
  towards where the recordings themselves start, end or join.
- The camera of a take that is only a video (no separate audio) now starts where its take is placed.
- A lane of takes recorded at a lower sample rate than the others drew its waveform with holes.
- A camera that starts a moment later than the playhead waits on its first frame instead of seeking over and over.
- Texts about muting one mic said "the other" with three or more mics.
- At faster playback speeds, a recording that had run out was asked to play again on every frame.

## 1.1.0 (2026-12-11)

New
- Cameras line up with the sound by themselves. A camera started earlier or later than the audio recorder, or two
  phones started one after the other, used to play out of step with the voices; now the first opening compares each
  camera's own sound with the mics and moves it into place (to within a hundredth of a second), says what it did and
  offers Undo. Right-click a camera's lane to line it up again or to move it by hand. A video's own sound and its
  picture always move together, and the length of the episode follows.
- The first screen speaks up before any editing starts: on a phone or tablet (with buttons to send the link to a
  computer), in a browser that can't make video files, and in a window that can't keep your work (private browsing).

Better
- Long audio exports (WAV) are written straight to the file instead of being built in memory first.
- When the part that makes video files, or the speech recognizer, can't be downloaded, the message says so in plain
  words.
- The words lane shows whole words, or words shortened with "…", instead of stray letters.
- "Cut all fillers" offers Undo right in its message, with your own undo shortcut.
- Typed time shifts accept seconds too ("1.5 s" as well as "1500").

Fixed
- After a first opening, the top bar kept saying "Reading the sound… 100%".
- A mic whose sound couldn't be read now says so in its lane instead of "reading sound…" forever.
- Moving a video's sound in time left its picture behind.
- The question about which edit to continue called the project file a "log file".
- The fine-tune panel said "made on the timeline" for cuts that came from "Cut all fillers" or from a pause.
- A mic's volume note ("auto +10") was cut off, and the fine-tune panel needed scrolling on smaller screens.
- The title on the first screen wrapped awkwardly on narrow windows.

## 1.0.0 (2026-12-11)

First release.

- Edit by the transcript: select words to cut them, bring them back, fix spellings (captions follow).
- Two cameras and two mics, each mic in its own timeline lane with volume, mute and solo; lanes resize separately.
- Split and cut on the timeline, silence one mic for a stretch, fine-tune any cut edge to the millisecond.
- Suggestions for fillers, repeats, stutters and long pauses, to cut or keep one by one or all at once.
- Camera choice for the whole video (automatic, side by side, or one person) or for any selected part.
- Automatic volume: every voice brought to the same loudness, with a limiter.
- Captions on the video with size, position and highlight styles.
- Export the finished video (MP4), the sound (WAV or M4A), captions (SRT) and the transcript (TXT).
- Optional project file (`.md`) on the finished screen, to continue an edit elsewhere.
- Optional automatic transcript with word timings, made on your computer.
- Customizable keyboard shortcuts.
- Work is saved in the browser as you go.
