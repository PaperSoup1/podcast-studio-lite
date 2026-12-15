# Podcast Studio Lite

**Version 1.4.0** · [What's new](CHANGELOG.md)

A podcast editor that runs in your browser. Drop in the recording, cut by the words in the transcript, fine-tune
every cut by ear, balance the voices, and export the finished video with captions. Your files never leave your
computer: there is no upload and no account.

## What you can bring in

| | |
|---|---|
| Video | one file per camera, as many as there are: `.mp4`, `.mov`, `.m4v`, `.webm`, `.3gp` (`.mkv` where the browser plays it) |
| Audio | one file per mic, as many as there are: `.wav` is best (also `.bwf`); `.m4a`, `.mp3`, `.flac`, `.aac`, `.ogg`, `.opus`, `.aiff`, `.caf` work. `.wav`, `.aiff`, `.caf`, `.flac`, `.m4a` and `.mp3` are read a few seconds at a time, so any length is fine; the others are read whole, which needs a lot of memory for recordings over an hour or so |
| Transcript | optional: subtitles (`.srt`, `.vtt`, `.sbv`, `.ass`, `.ssa`), or a transcript from a transcription tool as `.json` (word timings are kept) or `.txt` with times in it; ideally with the speakers' names (or let the app write one) |
| Project file | a `.md` project file saved earlier, to carry on with that edit |

Any mix works: a single video, three people with a camera and a mic each, videos only, audio only. Drop the files
or the whole folder they're in (folders inside it count too).

- **Who's who** comes from the file names (`sam_video.mp4`, `sam_mic.wav`), or from the folders when each person's
  files are in a folder of their own. Camera and recorder files with no name in them (`C0001.MP4`, `TR1.WAV`) are
  paired by length. Every name can be changed on the first screen before you start.
- **Recordings that stopped and started again** (one person's recording in two or more shorter files) go in one
  lane, and each take is placed where it happened in the conversation: the app works it out from who speaks when,
  and from the transcript if there is one. It says where it put them, with Undo, and the video recorded with each
  take moves along with it.
- **Files started at different moments** (a camera switched on after the recorder, two phones started one after the
  other) are lined up by their sound when you open them.
- **Left out by themselves:** the hidden system files that external drives keep next to every file, files that
  aren't recordings, and a recording of everyone mixed together when the separate mics are there. The first screen
  says what it left out.
- **Several episodes in one folder:** the app asks which one to edit.

## Editing

- **Transcript (left).** Select words and press <kbd>Delete</kbd> to cut them: they turn red and are skipped when
  you play. Select them again and press <kbd>Shift</kbd>+<kbd>Delete</kbd> to bring them back. Double-click a word
  to fix its spelling; the captions follow. The tabs at the top switch between the imported transcript and an
  automatic one.
- **Video (right).** Plays the edit as it will look. Under it, choose the camera for the whole video (Auto follows
  whoever is talking, Side by side shows everyone, or pick one person). With part of the timeline selected, the same
  buttons set the camera for just that part. Three or four cameras side by side are shown in a row or as a 2×2 grid,
  more as a grid of three across.
- **Timeline (bottom).** Cameras on top, then the words, then each mic in its own lane with its own volume, mute and
  solo. A lane of takes shows where each take starts, with the gaps between them darkened. Drag a lane's lower edge to
  make it taller or shorter.
  - *Cut on the timeline:* drag across it and press <kbd>Delete</kbd>. Or press <kbd>B</kbd> to split at the
    playhead, split again on the other side, click the piece in between and press <kbd>Delete</kbd>.
  - *Silence one mic:* select part of a mic's lane and press <kbd>M</kbd> (a cough, a "yeah" over the other person).
- **Cameras and sound in step.** A camera started earlier or later than the sound is lined up the first time the
  files are opened: the app compares the camera's own sound with the mics and moves it into place (to within a
  hundredth of a second, with Undo). Right-click a camera's lane to line it up again or to move it by hand; right-click a mic's
  lane to move that mic, or one take of it (a time like 22:42.9 works as well as milliseconds).
- **Fine-tune a cut.** Double-click a cut or press <kbd>R</kbd>. You see the sound right before and after it, move
  each edge in 5 ms, 1 ms or one-frame steps, and play the join until it sounds natural.
- **Suggestions.** Fillers (um, uh), repeated words, "you know", stutters and long pauses are listed for you to cut
  or keep, one by one or all at once. Nothing is cut without you. Fillers are known in English and Russian (э, ну, вот,
  как бы); repeated words and pauses are found in every language.
- **Automatic volume.** Each voice is brought to the same loudness, with a limiter so nothing clips. Every mic keeps
  its own slider on top of that (Settings turns the automatic part off).
- **Voice cleanup.** Each mic gets a rumble filter, is turned down between that person's phrases (less hiss, less
  echo of the others in the room) and is gently compressed so loud and soft words sit closer together. What you hear
  is what the export gets. Settings turns it off.
- **Captions.** Shown on the video and burned into the export. Style them with **Aa**: size, position, highlight.

Press <kbd>?</kbd> in the app for help and every shortcut. Shortcuts can be changed under Settings ▸ Keyboard
shortcuts.

## Exporting

**Export** (top right) makes:

- **Video** (`.mp4`, H.264 and AAC): the finished edit with the cameras, volumes, mutes, crossfades and captions
  applied, at the resolution and frame rate you choose.
- **Loudness**, for the video and the sound alike: −14 LUFS (how loud video sites and streaming services play
  things), −16 LUFS (podcast apps) or as it sounds. The whole mix is measured first, then raised or lowered as one
  piece, with every peak kept under −1 dB (true peak), and the finished screen says what came out.
- **Audio only:** the mixed sound as `.wav` or `.m4a`, or one mic on its own.
- **Captions & text:** `.srt` captions timed to the edit (or to the original recording), and a plain transcript.

When an export finishes you can also download the **project file** (`.md`). You only need it to keep the edit
outside this browser, to continue it on another computer, or to send it to someone who asked for it. Drop it back
in with the same recordings to pick up exactly where you left off. The format is described in
[docs/PROJECT_FILE.md](docs/PROJECT_FILE.md).

Your work is also saved in this browser as you go: the start screen lists recent edits.

## Automatic transcript (optional)

The **Automatic** tab writes a transcript with the exact timing of every word, on your computer. Pick the language
spoken in the recording (English, Russian, Spanish and about a hundred more), or let the app detect it. The first time,
the browser downloads a speech recognizer (40 to 250 MB, depending on the language and the quality you pick; up to
590 MB to run on the graphics card, which is faster on most computers) and keeps it for next time. Long episodes take
a while; you can keep editing meanwhile. Wrong language, or too many mistakes? **Make it again…** above the transcript
lets you choose again, and your cuts stay.

## Privacy

Everything runs in the browser tab: recordings, transcripts and edits are never uploaded, and there is no account
and no tracking. The page downloads two open-source libraries from a public CDN when they're first needed:
Mediabunny, to make the video, and, only if you use the Automatic tab, Transformers.js, which then downloads its
speech model from the public library it's published in. Nothing of yours is sent along.

A project file is only made when you download one. It holds your edit and its history, the names of your files, the
names you gave the people, the browser's version and screen size, and an anonymous device id (8 random characters)
so that two people's files can be told apart.

## Browsers

Made for Chrome and Edge on a computer; they also have the fastest video export. Other up-to-date desktop browsers
work for editing, and video export needs a browser with WebCodecs. It's designed for a keyboard and a mouse or
trackpad. The first screen says so straight away when it's opened on a phone or tablet (with a button to send the
link to a computer), when the browser can't make video files, or when the window can't keep your work (private
browsing).

## Running it yourself

A static site with no build step. Serve the folder over http and open it:

```
python3 _dev/serve.py            # http://localhost:8790
deno test --allow-read tests/    # unit tests
```

Opening `index.html` straight from disk doesn't work: browsers block JavaScript modules on `file://` pages.

| Folder | What's in it |
|---|---|
| `js/` | the app, as plain ES modules: `app.js` ties it together, `intake.js` works out whose each file is, `arrange.js` places takes in time, `sync.js` lines up files by their sound, `engine.js` plays the edit, `render.js` makes the video |
| `css/` | styles |
| `tests/` | unit tests for the editing logic |
| `docs/` | the project file format |
| `_dev/` | the local server |

## Credits

- [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0) reads and writes the video files.
- [Transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) runs the automatic transcript with
  [Whisper](https://github.com/openai/whisper) speech models (MIT) in the ONNX versions published by onnx-community.
- Most icons follow [Feather](https://github.com/feathericons/feather) (MIT).
