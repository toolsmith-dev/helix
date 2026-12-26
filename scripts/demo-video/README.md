# Helix Demo Video Generator (v2)

Reusable Playwright + `ffmpeg` pipeline that records launch-grade **16:9 desktop** (`1920×1080`) and **9:16 mobile** (`1080×1920`) Captain release demo videos (`38.0s @ 30fps`, H.264 `+faststart`) directly against the seeded `qa:serve` preview — featuring:

- **Tear-free 30fps vertical split-screen before/after wipe slider** (glowing cyan/white vertical divider + circular `◄ ►` drag-handle pill + frosted `Advanced` / `Simple` corner labels) wiping Advanced Mode away to reveal Simple Mode
- **Dynamic 2-act soundtrack (`--music auto`)** timed precisely to the wipe center-cross (`8.8s`): energetic 122 BPM pulsing synth arpeggio in Act 1 → airy filtered white-noise whoosh/shimmer crossfade → warm, blissful major-7th electric piano + stereo pad for Acts 2–5
- **Ultra-clean Mission Control Board** (`actionNeeded: []` intercepted cleanly via Playwright route handlers without modifying `qa:serve`) with zero `NEEDS YOU` banner clutter and balanced 4-column Kanban cards (`Queued → In Progress → Ready → Done`)
- **Timed frosted-glass explanatory caption overlays** tailored for both 16:9 desktop and 9:16 mobile

## Prerequisites

1. Build the frontend bundle once:
   ```bash
   npm run build
   ```
2. Ensure `ffmpeg` and `ffprobe` are available in `PATH`.
3. Playwright (`playwright` package + Chromium/Chrome browser). You can either install it locally (`npm install --no-save playwright && npx playwright install chromium`) or invoke the script through `npx --package=playwright`.

## Quick Start

Record **both** 16:9 desktop and 9:16 mobile MP4s with the dynamic 2-act soundtrack:

```bash
node scripts/demo-video/record-captain-demo.mjs --out-dir C:\dev\helix-acp
```

Or via `npx` if `playwright` is not installed in `node_modules`:

```bash
npx --package=playwright node scripts/demo-video/record-captain-demo.mjs --out-dir C:\dev\helix-acp
```

## CLI Options

| Flag | Default | Description |
| --- | --- | --- |
| `--format <desktop\|mobile\|both>` | `both` | Record 16:9 desktop (`1920×1080`), 9:16 mobile (`1080×1920`), or both. |
| `--music <auto\|none\|path>` | `auto` | `auto` synthesizes the dynamic 2-act soundtrack timed to the wipe (`8.8s`); `none` outputs silent video; `<path>` muxes your own `.mp3`/`.wav`/`.m4a` file (looped if shorter, mixed at `-14dB` with smooth fade-in/out). |
| `--out-dir <dir>` | `.` | Destination directory for rendered `.mp4` files. |
| `--desktop-name <file>` | `helix-captain-demo.mp4` | Output filename for the 16:9 desktop video. |
| `--mobile-name <file>` | `helix-captain-demo-mobile.mp4` | Output filename for the 9:16 mobile video. |
| `--port <port>` | `4197` | Temporary port used for the internal `qa:serve` instance. |
| `--keep-temp` | `false` | Retain intermediate segment `.mp4`, `.webm`, `.png`, and `.wav` files in the OS temp directory for debugging. |

## Examples

```bash
# Desktop-only with dynamic 2-act soundtrack
node scripts/demo-video/record-captain-demo.mjs --format desktop --out-dir ./demos

# Mobile-only with a custom MP3 backing track
node scripts/demo-video/record-captain-demo.mjs --format mobile --music ./tracks/chill.mp3 --out-dir ./demos

# Silent export (no audio track)
node scripts/demo-video/record-captain-demo.mjs --format both --music none --out-dir ./demos

# Generate standalone 2-act WAV soundtrack (wipe transition at 8.8s)
node scripts/demo-video/generate-ambient-music.mjs --duration 38 --wipe-at 8.8 --out ./soundtrack.wav
```

## v2 5-Act Storyboard (`38.0s @ 30fps`)

1. **Act 1 — "The Chaos" (`0:00–0:06.5`)**: Advanced Mode with full multi-project `CAPTAINS` sidebar, active sessions, and Active Workstreams drawer open, scored by an energetic 122 BPM pulsing synth beat.
2. **Act 2 — Hero Split-Screen Wipe (`0:06.5–0:13.5`)**: Tear-free 30fps vertical split-screen before/after wipe slider (`Advanced` ↔ `Simple`) with glowing cyan/white divider, circular `◄ ►` pill handle, subtle back-peek, and frosted corner labels. Right at `0:08.8` (50% center-cross), an airy whoosh/shimmer crossfades the music into warm major-7th ambient bliss.
3. **Act 3 — Workspace & Project Captains (`0:13.5–0:21.5`)**: Serene Simple Mode Workspace Captain chat with Milestone summary card + workstream chips, followed by the Captain selector dropdown showcasing the Workspace & Project Captains chain of command.
4. **Act 4 — Clean Mission Control Board (`0:21.5–0:31.5`)**: Ultra-clean 4-column Kanban board (**Queued → In Progress → Ready → Done**) with zero `NEEDS YOU` banner clutter, branch badges, and `Merged` / `Done` pills.
5. **Act 5 — Best of Both Worlds & Outro (`0:31.5–0:38.0`)**: Crisp toggle peek back to Advanced Mode and return to Simple Mode Workspace Captain, closing on *"Helix — Ship calmer."* with a smooth cosine fade-out.

> **Note:** Rendered `.mp4`, `.wav`, and `.png` files are output artifacts and should not be committed to git.
