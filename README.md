<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <img src="docs/logo-light.svg" alt="amilooking" width="360">
  </picture>
</h1>

**Find the best take of every line, fast.** amilooking is a review tool for on-camera pieces and voiceovers. Bring in your raw takes and your script. It transcribes everything, matches each take to the line it covers, and scores each take for script accuracy, fluency and eye contact. You pick the winners and send them straight to Premiere.

It runs two ways:

- **On your Mac.** Nothing leaves the machine. Best for a single editor working off local drives.
- **As a team server on AWS.** Everyone signs in from a browser, uploads clips, and the heavy lifting runs on a GPU. The server sleeps when nobody's using it, so you only pay while it's running.

---

## Contents

- [What it does](#what-it-does)
- [Quick start for teammates (hosted)](#quick-start-for-teammates-hosted)
- [Uploading proxies instead of originals](#uploading-proxies-instead-of-originals)
- [Quick start on your Mac](#quick-start-on-your-mac)
- [Your first review, step by step](#your-first-review-step-by-step)
- [Reading the scores](#reading-the-scores)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Getting your cut into Premiere](#getting-your-cut-into-premiere)
- [Running your own team server](#running-your-own-team-server)
- [Troubleshooting](#troubleshooting)
- [How it works](#how-it-works)
- [Licences and credits](#licences-and-credits)

## What it does

- **Script matching.** Each take is aligned word by word to your script, so you can see which line it covers, what was skipped, changed or added, and where the fillers ("um", "so", "like") are.
- **Take ranking.** Takes are ranked per line by a mix of eye contact, script accuracy, fluency and a small bonus for later attempts. Hover a score to see how it was made, and change the weights in Settings.
- **Eye-contact detection.** A gaze model checks where you're looking in every frame and flags the moments you glance down at your notes.
- **Stacked takes.** Every take of a line is stacked word by word or by time, with eye contact colour-coded. Click any word to play from there.
- **Picks, rejects and undo.** Pick one take per line, reject the bad ones, and undo with ⌘Z. Picks follow the audio when you edit the script.
- **Premiere.** A panel builds the sequence right in Premiere, with markers. Or export a Premiere XML file or a shot list.

## Quick start for teammates (hosted)

1. **Accept the invite.** Your admin adds you, and you get an email with the link and a temporary password. Sign in, then choose your own password.
2. **Wake the server if it's asleep.** If nobody has used it for 30 minutes it switches off to save money. Signing in wakes it, which takes about two minutes, and the page shows progress.
3. **Start a review.** Name it, drag in your clips, and paste or load your script. Files upload in the background, and processing starts as each one lands. For long camera recordings, [upload proxies](#uploading-proxies-instead-of-originals) instead.
4. **Review and export** as described [below](#your-first-review-step-by-step).

Your reviews are private to you. Delete ones you're done with: their footage takes up space on the shared server.

To use the **Premiere panel** with the hosted version, open **Account** in amilooking to download the panel and copy your personal token. Then follow [Premiere panel setup](#premiere-panel).

## Uploading proxies instead of originals

A 10 GB camera file can take a long time to upload. A 720p proxy of the same recording is about 1 GB an hour, and amilooking reviews it just as well: the transcript, eye contact and timings are the same. Exports and the Premiere panel still point at your original files.

1. Install ffmpeg once: `brew install ffmpeg`.
2. In Terminal, run this with your footage folder (or drag the folder into the window after the command):

   ```bash
   bash <(curl -fsSL https://raw.githubusercontent.com/aschmitz860/amilooking/main/tools/make-proxies.sh) ~/Footage/Shoot
   ```

   It uses your Mac's hardware encoder, keeps the timecode and audio, and writes `C0122.MP4.proxy.mp4` and so on into an `amilooking proxies` folder inside the footage folder. With no folder given, it asks you to choose one.
3. Upload the `.proxy.mp4` files to your review. Clips show the original name with a **proxy** tag.
4. Keep the originals where they are. When you build in Premiere, the panel finds them by name in the project or in your media folder. Premiere XML exports name the original files at their full resolution.

Proxies made by Premiere (`C0122_Proxy.mov`) also work. They're matched to the original by name without the extension.

## Quick start on your Mac

You need macOS (Apple Silicon recommended), Python 3.12 and [ffmpeg](https://ffmpeg.org) (`brew install ffmpeg`).

```bash
git clone https://github.com/aschmitz860/amilooking.git
cd amilooking
./run.sh
```

The first run creates a virtualenv, installs dependencies and downloads the models: about 90 MB for face and gaze, plus the Whisper speech model. Your browser then opens at <http://127.0.0.1:8777>.

You can also open a folder of clips straight away:

```bash
./run.sh ~/Footage/my-standup --port 8777
```

| Option | Meaning |
| --- | --- |
| `folder` | Folder of video or voiceover clips to open right away |
| `--port` | Port to serve on (default `8777`) |
| `--no-browser` | Don't open a browser tab |

## Your first review, step by step

1. **New review…** Bring in your takes. On a Mac, choose files or a folder. On the team server, drag them onto the drop zone.
2. **Add your script.** Paste it, or load a Word, text, RTF, OpenDocument or HTML file.
   - A messy paste is fine. Short lines like `INTRO`, `ACT 2` or `COLD OPEN` become section headers, as does any line starting with `#`.
   - Soundbites (`Sirena: The coast is…`, or a line that's all one quote) and text in `[brackets]` are shown as notes, not lines you need a take for. `VO:`, `HOST:` and similar labels are dropped.
   - Sentences broken by `..` or a line break carry on as one line.
   - Choose whether each *sentence* or each *line of the script* becomes something to pick a take for.
3. **Open the review.** Transcription starts, using your script to get names and unusual words right. You can start reviewing as soon as the first clip is done. The header pill shows progress, and you can click it for details on each clip.
4. **Pick takes.** On the left is your script, with ★ next to lines you've picked. On the right are the takes for the selected line, best first.
   - Press `Space` to play and `←` `→` to compare takes.
   - Press `↵` to pick. That moves you to the next line, and `⇧↵` picks and stays.
   - Press `X` to reject a take and `N` to jump to the next line without a pick.
   - Made a mistake? `⌘Z`.
5. **Export.** When every line has a pick, click **Export to Premiere**. See [Getting your cut into Premiere](#getting-your-cut-into-premiere).

Supported formats: `.mp4 .mov .m4v .mkv .webm .avi .mts .m2ts .mxf` for video and `.wav .aif .aiff .mp3 .m4a .aac .flac .bwf .caf` for audio.

## Reading the scores

Each take gets a score out of 100. Hover it for the breakdown.

| Bar | What it measures |
| --- | --- |
| **Eye** | Share of the take spent looking into the lens (video only) |
| **Script** | How closely the words match the script, and how much of the line is covered |
| **Fluency** | Fewer fillers and extra words is better |
| **Later** | A small bonus for later attempts, which are usually better |

Takes that cover less than 60% of a line, such as false starts, are *partial* and hidden unless you tick **show partial**. The take order is frozen while you're on a line, so the numbers don't shuffle under you. It updates when you move on.

If eye contact looks wrong, for example because the camera was off to one side, switch to the **Clips** view, pause on a frame where you're looking into the lens, and press `C`. `⇧C` applies that to every clip. The finer controls are under **Settings › Advanced**.

## Keyboard shortcuts

Press `?` in the app for the full list.

| Key | Action |
| --- | --- |
| `↑` `↓` | Previous / next line (Script) or clip (Clips) |
| `←` `→` | Previous / next take, or eye-contact stretch |
| `1`–`9` | Jump to take |
| `↵` / `⇧↵` | Pick and go to the next line / pick and stay |
| `X` | Reject take |
| `N` | Next line without a pick |
| `R` | Replay take |
| `Space` | Play / pause |
| `J` `K` `L` | Reverse / pause / forward (press again to go faster) |
| `,` `.` | Step one frame |
| `V` | Switch between Script and Clips |
| `⌘Z` / `⌘⇧Z` | Undo / redo a pick or reject |
| `C` / `⇧C` | Clips view: this frame is me looking at the lens / use it for every clip |

## Getting your cut into Premiere

The Export dialog has three options:

- **Premiere panel.** Builds the sequence in Premiere for you, with a marker at each line and wherever you look away (handy cut points for B-roll). Best option.
- **Premiere XML file.** Works with any Premiere version: use **File › Import**. On the team server, enter the folder your copies of the clips are in, so the XML points at them.
- **Shot list.** A printable page or CSV with source timecode and transcript for every pick, for a producer or an edit assistant.

Lines without a pick can be filled with the top-scored take. Those are marked **AUTO** in the markers, so you know nobody reviewed them.

### Premiere panel

The panel needs Premiere Pro 25.6 or later.

1. **Install it.** On a Mac running amilooking locally, run `premiere-panel/install.sh`. With the team server, download `amilooking.ccx` from **Account** and double-click it. Then restart Premiere.
2. **Open it.** Choose **Window › UXP Plugins › amilooking**.
3. **Connect.** It finds amilooking on this computer by itself. For the team server, open the panel's **Settings**, choose **Team server**, and paste the URL and your token from **Account**.
4. **Build.** In amilooking, choose **Export › Premiere panel › Send to Premiere**, then click **Build** in the panel.
   - It uses clips already in your Premiere project, matching them by file name.
   - Anything missing is imported from the **media folder** you choose, into an `amilooking` bin.
   - It either creates a new sequence that matches your footage, or overwrites the active sequence from the playhead. If that would write over existing clips, it asks first.

## Running your own team server

`infra/` holds Terraform for the whole setup:

- One GPU instance (g4dn, NVIDIA T4) running the app in Docker. It does transcription, encoding and gaze tracking on the GPU.
- CloudFront in front, with HTTPS.
- Cognito for sign-in. Only people you invite can get in.
- An S3 bucket for uploads.
- A small Lambda that shows a sign-in page and starts the instance when someone signs in while it's asleep.

The instance stops itself after 30 minutes with no activity and no processing. It also has a 12-hour cap per wake, in case something keeps it busy.

### What it costs

Costs are US East on-demand prices at the time of writing.

| | Cost |
| --- | --- |
| GPU instance (g4dn.2xlarge) | $0.75 per hour, **only while awake** |
| Disk (100 GB gp3) | about $8 a month |
| Public IPv4 address | about $3.60 a month |
| S3, CloudFront, Lambda, Cognito | cents a month for a small team |

So a quiet month costs about $12. A month with 40 hours of use costs about $42. The worst case for a single wake is about $9, if the 12-hour cap is reached. For a cheaper server, set `instance_type = "g4dn.xlarge"`, which costs $0.53 an hour and processes a little slower.

### Setting it up

You need an AWS account, [Terraform](https://www.terraform.io) 1.5+, and the AWS CLI signed in.

```bash
cd infra
terraform init
terraform apply                    # about 5 minutes; CloudFront takes the longest
./deploy.sh                        # builds the app on the server; about 10 minutes the first time
./add-user.sh you@example.com      # sends an invite with the link and a temporary password
```

Run `./deploy.sh` again after changing the code. It wakes the server if needed. `terraform output url` prints the address.

Settings live in `infra/variables.tf`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `region`, `availability_zone` | `us-east-1`, `us-east-1a` | Where to run |
| `instance_type` | `g4dn.2xlarge` | GPU instance size |
| `disk_gb` | `100` | Disk for the system, the app and everyone's reviews |
| `idle_minutes` | `30` | Stop after this long with no activity |
| `max_uptime_hours` | `12` | Hard cap per wake |
| `upload_retention_days` | `14` | How long S3 keeps the uploaded copies |

Keep `terraform.tfstate` private (it's git-ignored): it contains the app's secrets. To shut everything down for good, run `terraform destroy`.

A few differences from the Mac version:

- **Aspera is off on the team server.** Its credentials are per machine, not per person. Download from Aspera first, then upload.
- **Clips are uploaded.** The server can't see your drives, so the XML export and the panel relink to your local copies by file name.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| "The server is asleep" or a waking page | Wait about two minutes after signing in. The page reloads by itself. |
| "You've been signed out" | Click **Sign in**. Sessions last 30 days. |
| A clip says **failed** | Click the header pill to see why. Usually the file is damaged, still copying, or uses an unusual codec. Re-export it as H.264 or ProRes and add it again. |
| "Draft transcripts" warning | The full speech model wasn't available, so a smaller one was used. Transcripts are redone automatically once it is. |
| No takes for a line | The line may have been said quite differently. Edit the script to match, or find it in the **Clips** view. |
| Eye contact looks wrong | Pause on a frame where you're on the lens and press `C` in the Clips view. |
| Panel says "Token not accepted" | Make a new token in **Account** and paste it into the panel's Settings. |
| Panel says files are missing | Click **Choose media folder…** and point it at the folder with your copies of the clips. |
| Premiere XML can't find media | Use **Link Media** in Premiere and point it at your clips. |

## How it works

**Eye contact**

1. **MediaPipe Face Landmarker** finds the face and detects blinks.
2. **MobileGaze ResNet-34** ([yakhyo/gaze-estimation](https://github.com/yakhyo/gaze-estimation)) estimates gaze direction from a high-resolution face crop, 10 times a second.
3. The camera direction is found automatically: it's the gaze cluster closest to straight ahead. Every frame within the tolerance counts as eye contact. Short blinks are ignored, but long lowered-eye stretches (reading notes) count as looking away.

**Transcription**

Transcription uses [faster-whisper](https://github.com/SYSTRAN/faster-whisper) with `large-v3-turbo`, on the CPU on a Mac and on the GPU on the team server. To choose another model, run `AMILOOKING_WHISPER_MODEL=medium.en ./run.sh`.

**Where things are stored**

- Each review keeps its previews, transcripts, gaze data, picks and settings in a hidden `.amilooking/` folder next to the clips. Delete that folder to start over.
- Exports also go to `.amilooking/exports/`.
- Models live in `models/` and `~/.cache/huggingface/hub`. The gaze model is checked against a pinned SHA-256 before it's used.

| File | Purpose |
| --- | --- |
| `server.py` | FastAPI app, review state, background workers, sign-in for the hosted mode |
| `media.py` | ffmpeg probing, preview proxies, frame decoding, waveforms |
| `gaze.py`, `gazenet.py` | Face tracking and the gaze model |
| `transcribe.py` | faster-whisper transcription |
| `align.py` | Script parsing and take-to-script alignment |
| `scriptfile.py` | Reads Word, RTF, OpenDocument and HTML scripts |
| `premiere.py` | Premiere XML export |
| `aspera.py` | Aspera on Cloud integration (Mac only) |
| `cloud_auth.py`, `cloud_storage.py` | Hosted mode: Cognito sign-in and S3 uploads |
| `static/` | Web app |
| `premiere-panel/` | Premiere Pro UXP panel |
| `Dockerfile`, `infra/` | Team server: container and Terraform |

## Licences and credits

amilooking is MIT licensed (see [LICENSE](LICENSE)). It builds on:

- [MediaPipe](https://github.com/google-ai-edge/mediapipe), Apache 2.0.
- [faster-whisper](https://github.com/SYSTRAN/faster-whisper), MIT. The Whisper models are by OpenAI, MIT.
- [yakhyo/gaze-estimation](https://github.com/yakhyo/gaze-estimation), MIT. Its weights were trained on the [Gaze360](http://gaze360.csail.mit.edu) dataset, which has research-oriented terms; check these before commercial use.
