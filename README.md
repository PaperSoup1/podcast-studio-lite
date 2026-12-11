# Podcast Studio Lite

**Version 1.0.0** · [What's new](CHANGELOG.md)

A podcast editor that runs in your browser. Drop in the recording, cut by the words in the transcript, fine-tune
every cut by ear, balance the voices, and export the finished video with captions. Your files never leave your
computer: there is no upload and no account.

## What you can bring in

| | |
|---|---|
| Video | up to 2 cameras (one per person): `.mp4`, `.mov`, `.webm` |
| Audio | up to 2 mic recordings (one per person): `.wav` is best; `.m4a`, `.mp3`, `.flac` work |
| Transcript | optional: an `.srt` or `.vtt`, ideally with the speakers' names (or let the app write one) |
| Project file | a `.md` project file saved earlier, to carry on with that edit |

Any mix works, even a single video. Name the files after the people (`sam_video.mp4`, `sam_mic.wav`) and each mic
is paired with its camera automatically.

## Editing

- **Transcript (left).** Select words and press <kbd>Delete</kbd> to cut them: they turn red and are skipped when
  you play. Select them again and press <kbd>Shift</kbd>+<kbd>Delete</kbd> to bring them back. Double-click a word
  to fix its spelling; the captions follow. The tabs at the top switch between the imported transcript and an
  automatic one.
- **Video (right).** Plays the edit as it will look. Under it, choose the camera for the whole video (Auto follows
  whoever is talking, Side by side shows both, or pick one person). With part of the timeline selected, the same
  buttons set the camera for just that part.
- **Timeline (bottom).** Cameras on top, then the words, then each mic in its own lane with its own volume, mute and
  solo. Drag a lane's lower edge to make it taller or shorter.
  - *Cut on the timeline:* drag across it and press <kbd>Delete</kbd>. Or press <kbd>B</kbd> to split at the
    playhead, split again on the other side, click the piece in between and press <kbd>Delete</kbd>.
  - *Silence one mic:* select part of a mic's lane and press <kbd>M</kbd> (a cough, a "yeah" over the other person).
- **Fine-tune a cut.** Double-click a cut or press <kbd>R</kbd>. You see the sound right before and after it, move
  each edge in 5 ms, 1 ms or one-frame steps, and play the join until it sounds natural.
- **Suggestions.** Fillers (um, uh), repeated words, "you know", stutters and long pauses are listed for you to cut
  or keep, one by one or all at once. Nothing is cut without you.
- **Automatic volume.** Each voice is brought to the same loudness, with a limiter so nothing clips. Every mic keeps
  its own slider on top of that (Settings turns the automatic part off).
- **Captions.** Shown on the video and burned into the export. Style them with **Aa**: size, position, highlight.

Press <kbd>?</kbd> in the app for help and every shortcut. Shortcuts can be changed under Settings ▸ Keyboard
shortcuts.

## Exporting

**Export** (top right) makes:

- **Video** (`.mp4`, H.264 and AAC): the finished edit with the cameras, volumes, mutes, crossfades and captions
  applied, at the resolution and frame rate you choose.
- **Audio only:** the mixed sound as `.wav` or `.m4a`, or one mic on its own.
- **Captions & text:** `.srt` captions timed to the edit (or to the original recording), and a plain transcript.

When an export finishes you can also download the **project file** (`.md`). You only need it to keep the edit
outside this browser, to continue it on another computer, or to send it to someone who asked for it. Drop it back
in with the same recordings to pick up exactly where you left off. The format is described in
[docs/PROJECT_FILE.md](docs/PROJECT_FILE.md).

Your work is also saved in this browser as you go: the start screen lists recent edits.

## Automatic transcript (optional)

The **Automatic** tab writes a transcript with the exact timing of every word, on your computer. The first time,
the browser downloads a speech recognizer (40 to 250 MB, depending on the quality you pick) and keeps it for next
time. Long episodes take a while; you can keep editing meanwhile.

## Privacy

Everything runs in the browser tab. Recordings, transcripts and edits are never uploaded. The app downloads two
libraries from a public CDN when they are first needed: Mediabunny, to make the video, and, only if you use the
Automatic tab, Transformers.js with its speech model. Project files carry an anonymous device id (8 random
characters) so two people's files can be told apart. No names or addresses are recorded.

## Browsers

Made for Chrome and Edge on a computer; they also have the fastest video export. Other up-to-date desktop browsers
work for editing, and video export needs a browser with WebCodecs. It's designed for a keyboard and a mouse or
trackpad.

## Running it yourself

A static site with no build step. Serve the folder over http and open it:

```
python3 _dev/serve.py            # http://localhost:8790
deno test --allow-read tests/    # unit tests
```

Opening `index.html` straight from disk doesn't work: browsers block JavaScript modules on `file://` pages.

| Folder | What's in it |
|---|---|
| `js/` | the app, as plain ES modules: `app.js` ties it together, `engine.js` plays the edit, `render.js` makes the video |
| `css/` | styles |
| `tests/` | unit tests for the editing logic |
| `docs/` | the project file format |
| `_dev/` | the local server |

## Credits

- [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0) reads and writes the video files.
- [Transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) runs the automatic transcript with
  [Whisper](https://github.com/openai/whisper) speech models (MIT) in the ONNX versions published by onnx-community.
- Most icons follow [Feather](https://github.com/feathericons/feather) (MIT).
