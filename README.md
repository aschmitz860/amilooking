# amilooking

**Find the best take of every line — fast.** amilooking is a local review tool for on-camera pieces and voiceovers. Drop in your raw takes and your script, and it transcribes everything, matches each take to the line it covers, scores it for accuracy, fluency and eye contact, and lets you pick winners and send them straight to Premiere.

Everything runs on your Mac. No footage, audio or script ever leaves the machine.

![amilooking reviewing four takes of a line: script on the left, player with eye-contact badge and timeline, the takes stacked word by word, and ranked take cards on the right](docs/screenshot.png)

---

## What it does

- **Script matching.** Each spoken take is aligned word by word to your script, so you see which line it covers, what was skipped, swapped or added, and where the fillers ("um", "so", "like") are.
- **Take ranking.** Takes are ranked per line by a weighted mix of eye contact, script accuracy, fluency and recency (later takes are usually better). All weights are adjustable.
- **Eye-contact detection.** A gaze-estimation model reads where you're looking in every frame and highlights the stretches where you're on the lens — and, crucially, catches the moments you glance down at your notes.
- **Stacked takes.** See every take of a line stacked on top of each other, lined up by word or by time, with the eye-contact stretches colour-coded. Click any word to play from there.
- **Picks and rejects.** Pick one take per line, reject the bad ones. Picks survive script edits — they move to the matching line automatically.
- **Premiere export.** Export your picks as a Premiere sequence (XML) with handles, plus a shot list as CSV or HTML.
- **Starts working immediately.** Previews are playable while they're still being built, and new files dropped into the folder are picked up automatically.
- **Aspera on Cloud.** Optionally pull clips straight from an Aspera on Cloud workspace into a project.

## Requirements

- macOS (Apple Silicon recommended — the gaze model runs on the Neural Engine via CoreML)
- Python 3.12
- [ffmpeg](https://ffmpeg.org) — `brew install ffmpeg`
- Optional, for Aspera: [`ascli`](https://github.com/IBM/aspera-cli) — `gem install aspera-cli`

## Quick start

```bash
git clone https://github.com/aschmitz860/amilooking.git
cd amilooking
./run.sh
```

The first run creates a virtualenv, installs dependencies and downloads the models (~90 MB for face and gaze, plus the Whisper speech model). Your browser opens at <http://127.0.0.1:8777>.

You can also open a folder of clips directly:

```bash
./run.sh ~/Footage/my-standup --port 8777
```

| Option | Meaning |
| --- | --- |
| `folder` | Folder of video or voiceover clips to open right away |
| `--port` | Port to serve on (default `8777`) |
| `--no-browser` | Don't open a browser tab |

## Workflow

1. **New review…** — pick your video or audio files (or a whole folder).
2. **Add your script** — paste it, or load a `.txt`, `.md`, `.docx`, `.doc`, `.rtf`, `.odt` or `.html` file. Lines starting with `#` are treated as headers.
3. **Open** — transcription starts, using the script to get names and unusual words right. Previews and gaze tracking start immediately.
4. **Review** — step through lines, compare takes, pick and reject.
5. **Export** — send picks to Premiere as an XML sequence, or save a shot list.

Supported formats: `.mp4 .mov .m4v .mkv .webm .avi .mts .m2ts .mxf` for video and `.wav .aif .aiff .mp3 .m4a .aac .flac .bwf .caf` for audio.

## Keyboard shortcuts

**Script view**

| Key | Action |
| --- | --- |
| `↑` `↓` | Previous / next line |
| `←` `→` | Previous / next take |
| `1`–`9` | Jump to take |
| `Space` | Play / pause |
| `J` `K` `L` | Reverse / pause / forward (press again to go faster) |
| `R` | Replay take |
| `↵` | Pick take |
| `X` | Reject take |
| `Tab` | Switch to clips view |

**Clips view**

| Key | Action |
| --- | --- |
| `↑` `↓` | Previous / next clip |
| `←` `→` | Previous / next eye-contact chunk |
| `Space` | Play / pause |
| `J` `K` `L` | Reverse / pause / forward |
| `C` | Calibrate camera direction to this frame |
| `⇧C` | Calibrate all clips to this frame |
| `Tab` | Switch to script view |

## How eye contact is detected

1. **MediaPipe Face Landmarker** finds the face and detects blinks.
2. **MobileGaze ResNet-34** ([yakhyo/gaze-estimation](https://github.com/yakhyo/gaze-estimation)) estimates gaze direction from a high-resolution face crop, at 10 frames per second.
3. The camera direction is found automatically — the gaze cluster closest to straight-ahead — and every frame within the tolerance counts as eye contact. Short blinks are ignored; long lowered-eye stretches (reading notes) count as looking away.

If it looks off, pause on a frame where you're looking into the lens and press `C`. Tolerance, smoothing and minimum durations are all in **Settings**, along with a switch back to the older landmark-only method for comparison.

## Transcription

Transcription uses [faster-whisper](https://github.com/SYSTRAN/faster-whisper) locally, with `large-v3-turbo` by default. If that model isn't downloaded yet, the best cached model is used instead (the header shows a warning), and transcripts are redone automatically once the better model is available.

To choose a different model:

```bash
AMILOOKING_WHISPER_MODEL=medium.en ./run.sh
```

## Premiere panel

`premiere-panel/` is a UXP panel for Premiere Pro 25.6 or later that builds your picks straight into a sequence, so there's no XML to import. Install it with `premiere-panel/install.sh`, restart Premiere, and open **Window › UXP Plugins › amilooking**. In amilooking, open **Export** and click **Send to Premiere**. Then click **Build** in the panel. It imports any media the project doesn't have yet, then either creates a new sequence that matches the footage or overwrites the active sequence from the playhead. It adds line and look-away markers too. The panel finds amilooking on ports 8777–8796.

## Aspera on Cloud

Click **Aspera…** in the app to connect to your Aspera on Cloud organisation and download clips straight into a project folder. Many organisations block the default CLI client; if you see an "invalid issuer" error, ask your Aspera admin to create an API client (with JWT enabled for your user) and enter its client ID and secret in the setup panel. The secret is stored in a private config file (`0600`) and never passed on the command line.

## Where things are stored

- **Project data** lives in a hidden `.amilooking/` folder inside the project folder: previews, transcripts, gaze data, your picks and settings.
- **Exports** are saved to `.amilooking/exports/` as well as downloaded through the browser.
- **Models** are kept in `models/` (face and gaze) and `~/.cache/huggingface/hub` (Whisper). The gaze model is downloaded from GitHub Releases and verified against a pinned SHA-256 before use.

Delete `.amilooking/` to start a project from scratch.

## Project layout

| File | Purpose |
| --- | --- |
| `server.py` | FastAPI app, project state, background workers |
| `media.py` | ffmpeg probing, preview proxies, frame decoding, waveforms |
| `gaze.py` | Face tracking and per-frame gaze |
| `gazenet.py` | Gaze-estimation model (ONNX) download, verification and inference |
| `transcribe.py` | faster-whisper transcription |
| `align.py` | Script parsing and take-to-script alignment |
| `premiere.py` | Premiere XML export |
| `aspera.py` | Aspera on Cloud integration via `ascli` |
| `static/` | Web UI |
| `premiere-panel/` | Premiere Pro UXP panel |

## Licences and credits

- [MediaPipe](https://github.com/google-ai-edge/mediapipe) — Apache 2.0
- [faster-whisper](https://github.com/SYSTRAN/faster-whisper) — MIT; Whisper models by OpenAI, MIT
- [yakhyo/gaze-estimation](https://github.com/yakhyo/gaze-estimation) — MIT. Note that its weights were trained on the [Gaze360](http://gaze360.csail.mit.edu) dataset, which has research-oriented terms; check these before commercial use.
