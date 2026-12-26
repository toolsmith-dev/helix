# Helix Demo Video Generator

Reusable Playwright + `ffmpeg` pipeline that records crisp **16:9 desktop** (`1920×1080`) and **9:16 mobile** (`1080×1920`) Captain release demo videos directly against the seeded `qa:serve` preview — complete with **timed frosted-glass text overlays** and **warm, royalty-free ambient background music**.

## Prerequisites

1. Build the frontend bundle once:
   ```bash
   npm run build
   ```
2. Ensure `ffmpeg` and `ffprobe` are available in `PATH`.
3. Playwright (`playwright` package + Chromium browser). You can either install it locally (`npm install --no-save playwright && npx playwright install chromium`) or invoke the script through `npx --package=playwright`.

## Quick Start

Record **both** 16:9 desktop and 9:16 mobile MP4s with auto-generated warm ambient music:

```bash
node scripts/demo-video/record-captain-demo.mjs --out-dir ..
```

Or via `npx` if `playwright` is not installed in `node_modules`:

```bash
npx --package=playwright node scripts/demo-video/record-captain-demo.mjs --out-dir ..
```

## CLI Options

| Flag | Default | Description |
| --- | --- | --- |
| `--format <desktop\|mobile\|both>` | `both` | Record 16:9 desktop (`1920×1080`), 9:16 mobile (`1080×1920`), or both. |
| `--music <auto\|none\|path>` | `auto` | `auto` synthesizes a warm major-7th electric-piano/pad track; `none` outputs silent video; `<path>` muxes your own `.mp3`/`.wav`/`.m4a` file (looped if shorter than the video, mixed at `-14dB` with smooth fade-in/out). |
| `--out-dir <dir>` | `.` | Destination directory for rendered `.mp4` files. |
| `--desktop-name <file>` | `helix-captain-demo.mp4` | Output filename for the 16:9 desktop video. |
| `--mobile-name <file>` | `helix-captain-demo-mobile.mp4` | Output filename for the 9:16 mobile video. |
| `--port <port>` | `4197` | Temporary port used for the internal `qa:serve` instance. |
| `--keep-temp` | `false` | Retain intermediate `.webm` and `.wav` files in the OS temp directory for debugging. |

## Examples

```bash
# Desktop-only with auto ambient music
node scripts/demo-video/record-captain-demo.mjs --format desktop --out-dir ./demos

# Mobile-only with a custom MP3 backing track
node scripts/demo-video/record-captain-demo.mjs --format mobile --music ./tracks/chill.mp3 --out-dir ./demos

# Generate standalone ambient WAV only
node scripts/demo-video/generate-ambient-music.mjs --duration 38 --out ./ambient.wav
```

## Scene Outline (~36s)

1. **0:00–0:05** — Simple Mode · Workspace Captain chat
2. **0:05–0:10** — Workspace & Project Captains switcher (chain of command)
3. **0:10–0:17** — Mission Control Kanban Board
4. **0:17–0:23** — Live pipeline columns (`Queued → In Progress → Ready → Done`)
5. **0:23–0:30** — One-click switch from Simple Mode to Advanced Mode
6. **0:30–0:36** — Dedicated `CAPTAINS` sidebar & Active Workstreams drawer

> **Note:** Rendered `.mp4` / `.wav` files are output artifacts and should not be committed to git.
