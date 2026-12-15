# The project file (`.md`)

Applies to Podcast Studio Lite 1.1.0 · format `podcast-studio-lite/edit-log`, version 1 (1.1.0 only added fields)

The project file holds one edit and its full history. You get it from the finished screen after an export, or from
Export ▸ Captions & text ▸ Project file. Drop it back into the app together with the same recordings to continue
exactly where it was left.

It is a Markdown file in two halves: a summary written for people, then the data the app reads back.

```
<!-- podcast-studio-lite:edit-log v1 -->
# <project name>
Project file · Podcast Studio Lite 1.0.0 · exported <date> · device <id>
## Summary          length before and after, cuts, fine-tuning, fixes, mutes, suggestions, time spent
## Cuts             every cut with the words around it
## Fine-tuning      how far each edge was moved by hand
## Spelling fixes
## Mic mutes        (when there are any)
## Cameras          (when there are any)
## Suggestions      what was found, cut and kept
## Cuts taken back  (when there are any)
## Notes            (when there are any)
## Listening        which parts were played, including long stretches that never were
## Project data     one ```json block: everything below
```

To read it in code, take the first fenced `json` block after the last `## Project data` heading (files from early
builds call that heading `## Machine data`) and check that `format` is `"podcast-studio-lite/edit-log"`.

## Project data

Times are **seconds on the original (uncut) timeline** unless a field name says `ms`.

| field | what |
|---|---|
| `format`, `version`, `app`, `exported` | `"podcast-studio-lite/edit-log"`, `1`, the app version, ISO time |
| `project` | `{id, name, created, updated}` (ms since 1970) |
| `device`, `editor` | an anonymous id for the browser that made the edit (8 hex characters, random), and `"device-<id>"` |
| `files` | `[{name, size, lastModified, kind: video / audio / subs, person, duration}]` |
| `people` | `[{name, color}]`; the index is the person number used elsewhere |
| `duration`, `edited`, `fps` | original length, edited length, video frame rate |
| `tracks` | mics: `[{id, label, person, file, gainDb, autoDb, trimDb, speechDb, offset, sr, parts}]`. `gainDb` is the total volume change: `autoDb` (automatic levelling) plus `trimDb` (the mic's slider). `speechDb` is the measured loudness of the speech, `offset` the sync shift in seconds. `parts` (1.2.0 and later) is only there for a lane of takes (a recording that stopped and started again): `[{file, offset, duration, fromVideo}]`, each take's file and where it starts on the timeline; `file` is then the first take's and `offset` is 0 |
| `cams` | `[{id, label, person, lane, file, offset, duration}]`. `offset` is where the camera sits in time, in seconds: its own time 0 plays at `offset` on the timeline (positive = it was started after the sound). Set when the app lines the cameras up with the sound, or by hand. `lane` (1.2.0 and later) is the camera lane the file is in: the takes of one camera share a lane, named by the id of its first camera; `edit.camMode` and `edit.cams` refer to lanes |
| `sync` | the automatic lining up (1.1.0 and later), or `null`: `{at, cams: {id: {lag, r, z, ratio, overlap, sure, applied, undone}}}`. `lag` is the shift found (seconds), `r` the correlation of the two loudness curves at that shift, `z` and `ratio` how clearly it beat every other shift, `sure` whether that was clear enough to act on, `applied` whether the camera was moved (false when it was already in place), `undone` when the move was undone; `none: true` when the camera had no sound to compare. The newest check of each camera is kept |
| `arranged` | placing the takes in time (1.2.0 and later), or `null`: `{at, mics: {id: [{file, offset, how, snap, sure, r, undone}]}}`. `how` is `sound` (matched to the other mics' sound), `turns` (matched to who speaks when, and the transcript) or `order` (couldn't tell: after the take before it, in file-name order); `snap` says whether it was put at the `start`, the `end` or right `after` the take before; `r` is the match found |
| `transcripts.uploaded` | the imported transcript: `{name, cues, cueList, fit, words}`; `cueList` rows are `[start, end, text, speaker]` |
| `transcripts.local` | the automatic transcript: `{model, language, device, done, words}`; `language` is the code of the language it's in, like `"ru"` (1.4.0 and later), or `null` |
| `wordFormat` | `words` rows are `[start_ms, end_ms, word, speaker, timing]`. Timing: `e` shared out over the caption line's time, `w` the imported transcript's own word times (1.2.0 and later), `r` taken from the automatic transcript, `i` in between, `l` automatic transcript, `f` fitted (older versions) |
| `active` | the transcript that word numbers refer to: `"uploaded"` or `"local"` |
| `edit` | the edit itself (below) |
| `suggestionFormat`, `suggestions` | rows `[first word, last word, kind, decision, how it was decided, start_ms, end_ms, prior]`; the decision is `cut`, `keep` or `open` (never decided) |
| `settings` | room kept before and after text cuts, pause rules, default crossfade, automatic volume on or off |
| `captions` | the caption style |
| `stats` | the numbers in the summary |
| `sessions` | sittings: `[{i, start, end, n, ua, screen, win}]` |
| `listened`, `listenedEdit` | merged `[a, b]` stretches that were played, on the original and on the edited timeline |
| `events` | every action, in order (below) |

### `edit`

- `cuts`: `[{id, a, b, via, at, auto: {a, b}, xf, n, src, sid, reason}]`. `via` says how the cut was made: `text`
  (transcript), `timeline`, `piece` (a split piece), `suggest`, `bulk` ("Cut all"), `pause`. `auto` is where the
  edges were first put and `a`/`b` where they ended up, so `a - auto.a` is the hand adjustment. `n` counts edge
  moves, `xf` is the crossfade in ms, `src` = `{t: transcript, i0, i1}` the word range it came from, `sid` the
  suggestion it came from. `label` (optional, 1.2.1): a few words on why the cut is there, written by whatever made
  the project file; shown when pointing at the cut and in the fine-tune panel, in place of how it was made.
- `mutes`: `[{id, track, a, b, via}]`: one mic silenced for a stretch.
- `fixes`: `[{id, t, i0, i1, from, to, s, via, all, of}]`: spelling fixes on word ranges; `of` points to the fix
  that a "fix every copy" came from.
- `camMode`: the camera for the whole video: `"auto"` (whoever is talking), `"both"` (everyone side by side) or a camera lane id.
- `cams`: `[{id, a, b, cam}]`: parts with a camera picked by hand (`cam` is `"auto"`, `"both"` or a camera id).
- `splits` (times), `notes` (`[{id, t, text}]`), `sugg` (`{sid: {d: keep / cut, via, at}}`).

### `events`

Each event is `{s, t, k, …}`: `s` the sitting number, `t` ms since that sitting started, `k` the kind. Events with
`ui: 1` are interface actions (zoom, panels, seeking) rather than editing decisions. Kinds:

- **cutting:** `cut` (with the words, context before and after, and how far each edge is from the nearest kept
  word), `uncut` (a whole cut taken back), `restore`, `split`, `cut-reset`, `confirm-big-cut`, `sel`
- **fine-tuning:** `refine-open`, `cut-edge` (`edge` a or b, `from`, `to`, `d` in ms, `ctl` how it moved: arrow
  keys in 5 ms / 1 ms / frame steps, buttons, dragging, clicking, quietest spot, word edge, or the timeline),
  `refine-play` (through the cut, original, removed part), `refine-zoom`, `refine-loop`, `refine-autoplay`, `xf`,
  `refine-close` (result, time spent, moves, plays, total edge change)
- **mics and cameras:** `mute`, `unmute`, `mute-edge`, `mic-mute` and `mic-solo` (listening only), `gain`,
  `auto-volume`, `volume-migrated`, `offset` (a file moved in time by hand; `take: true` when a take moved with the
  video recorded with it), `sync` and `sync-undo` (lining up the cameras with the sound), `arrange` and
  `arrange-undo` (placing takes in time), `cam`, `cam-mode`
- **words:** `fix-open`, `fix`, `fix-cancel`, `sugg` (`d`: cut / keep / reopen), `sugg-panel`, `find`, `tab`,
  `note`, `import-transcript`, `align`, `fit`
- **playback:** `play`, `pause`, `seek`, `scrub`, `goto-cut`, `mode`, `rate`, `ended`, `glitch`, `follow`
- **app:** `open`, `close`, `peaks`, `local-start`, `local-language` (the language it heard), `local-finished`, `local-failed`, `local-stop`, `setting`,
  `keys`, `shortcuts`, `snap`, `tl-view`, `zoom`, `zoom-fit`, `lane-h`, `split-panels`, `captions-style`,
  `export-start`, `export`, `export-cancel`, `export-failed`, `rename`, `help`, `undo`, `redo`, `hidden`,
  `visible`
