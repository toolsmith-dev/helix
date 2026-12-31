# Helix Promo Video Renderer

Deterministic storyboard-to-MP4 renderer used by the `feature-promo-video` workflow (`.helix/workflows/feature-promo-video.yaml`).

Every rendered video uses the required three-part structure:

1. **Intro** — the Helix logo centered with the video title.
2. **Demo** — one scene per showcase view/feature: captured screenshot in a framed card with subtle Ken Burns zoom and an animated caption pill.
3. **Outro** — the Helix logo centered with the closing phrase (default: `Come try the workflows now`).

Frames are rendered in headless Chrome/Edge over the Chrome DevTools Protocol (no Playwright or npm dependencies) and piped as JPEG frames into `ffmpeg`. Every visual state is a pure function of time, so renders are deterministic.

## Requirements

- Node.js 22+ (global `WebSocket` / `fetch`)
- `ffmpeg` and `ffprobe` in `PATH`
- Chrome or Edge installed (auto-discovered, or pass `--browser <path>` / set `CHROME_PATH` or `HELIX_BROWSER_PATH`)

## CLI

```bash
node scripts/promo-video/render-promo-video.mjs \
  --storyboard <storyboard.json> \
  --out <out-dir>/<title-slug>.mp4 \
  [--music auto|none|<path>] \
  [--review-dir <dir>] \
  [--fps 30] [--width 1920] [--height 1080] \
  [--browser <path>] [--keep-temp]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--storyboard <path>` | required | Storyboard JSON (schema below). |
| `--out <path>` | `<storyboard dir>/<title-slug>.mp4` | Output MP4 (H.264 `yuv420p`, `+faststart`). When omitted, `<title-slug>` is derived from `storyboard.title` via `promoFilenameFromTitle` (lowercase kebab-case, accents stripped, non-alphanumeric runs collapsed to `-`, capped at 60 chars on a `-` boundary, fallback `helix-promo-video.mp4`). |
| `--music <auto\|none\|path>` | `auto` | `auto` synthesizes the deterministic tech-forward promo soundtrack via `scripts/promo-video/generate-promo-music.mjs` (118 BPM melodic synthwave groove driven by the storyboard music direction, with the rhythmic drop at the intro/demo cut and a warm pad resolve in the outro); `none` renders silent; `<path>` loops and fades a local `.mp3`/`.wav`/`.m4a` track. |
| `--review-dir <dir>` | none | Writes `metadata.json` (ffprobe summary + segments + music direction), extracted `frames/*.png` (intro/demo/outro midpoints), and a labeled `contact-sheet.png` for review. |
| `--fps <n>` | `30` | Frames per second (10-60). |
| `--width` / `--height` | `1920` / `1080` | Output dimensions (even integers; 16:9 is rendered at native stage scale, other sizes letterbox the 1920x1080 stage). |
| `--browser <path>` | auto | Explicit Chrome/Edge/Chromium executable. |
| `--keep-temp` | off | Keep the temporary render HTML/music directory for debugging. |

### Music

There is no AI music generator in the repo; the workflow uses **Neon's music direction** as creative guidance and produces audio deterministically:

- `auto` — `scripts/promo-video/generate-promo-music.mjs` synthesizes a royalty-free stereo 16-bit WAV (118 BPM 4/4 tech-forward melodic synthwave driven by the storyboard's `music` direction: rising pad/arp intro with a soft downbeat hit at the intro/demo cut, continuous groove with ping-pong 16th arpeggio, soft four-on-the-floor kick + muted clap/rim, shaker hats, sub/mid bass pulse, Rhodes-style e-piano stabs, airy pad, and an 8-bar lead hook with echo; subtle lift in the final ~20s and 1-bar fills every 8 bars; warm Cmaj9 -> Cmaj7 pad/e-piano resolve with a cosine fade-out), muxed as 192 kbps AAC. The storyline syncs to the timeline automatically; the music stays swap-able via `--music <path>`.
- custom path — the local track is looped if shorter than the video, faded in/out, and muxed as AAC.
- `none` — video-only MP4 with no audio stream.

To use a studio/AI-generated track, render with `--music <path>` (the workflow's `music` input accepts `auto`, `none`, or a path).

## Storyboard schema

```json
{
  "title": "Helix Workflows, End to End",
  "closingPhrase": "Come try the workflows now",
  "theme": "dark",
  "intro": { "durationSeconds": 3.5 },
  "scenes": [
    {
      "id": "workflow-library",
      "view": "Workflow Library",
      "caption": "Browse, launch, and monitor every repo workflow in one place.",
      "screenshot": "/abs/path/to/workflow-library.png",
      "durationSeconds": 6.0,
      "zoom": { "from": 1.0, "to": 1.05, "originX": 0.5, "originY": 0.5 }
    }
  ],
  "outro": { "durationSeconds": 3.5 },
  "music": {
    "style": "Modern synth-electronic",
    "mood": "Confident, calm, optimistic",
    "tempoBpm": 118,
    "energyArc": "Energetic open -> warm relaxed finish",
    "instruments": ["pulsing synth arpeggio", "warm electric piano", "airy pad"],
    "notes": "Guidance for the synthesized bed or for swapping in a custom track."
  }
}
```

Rules enforced by the renderer:

- `title` and `closingPhrase` are required non-empty strings; `theme` is `dark` or `light` (default `dark`).
- `scenes` is 1-12 entries; each needs a non-empty `view`, non-empty `caption`, an existing PNG/JPEG/WebP `screenshot` (absolute or relative to the storyboard/repo root), and a `durationSeconds` between 1 and 60.
- `intro` and `outro` durations are 1-20 seconds (default 3.5 each); total duration is capped at 240 seconds.
- `zoom.from` / `zoom.to` are clamped to 0.9-1.3; `originX` / `originY` to 0-1.
- snake_case aliases (`closing_phrase`, `duration_seconds`, `screenshot_path`, `label`, `image`, ...) are accepted.

## Output

The script prints machine-readable lines:

```text
PROMO_VIDEO_RENDERED <abs mp4 path>
PROMO_VIDEO_DURATION_SECONDS <seconds>
PROMO_VIDEO_FRAMES <count>
PROMO_VIDEO_MUSIC_MODE <auto|none|custom>
PROMO_VIDEO_AUDIO <codec sampleRateHz channels | none>
PROMO_VIDEO_REVIEW_METADATA <metadata.json path>   (when --review-dir is set)
PROMO_VIDEO_CONTACT_SHEET <contact-sheet.png path> (when --review-dir is set)
PROMO_VIDEO_REVIEW_FRAMES <comma-separated frame paths>
```

## Tests

```powershell
pnpm exec vitest run scripts/promo-video/render-promo-video.test.mjs
```

Rendered MP4s, WAVs, and review artifacts are outputs; do not commit them.
