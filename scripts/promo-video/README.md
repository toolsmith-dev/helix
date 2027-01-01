# Helix Promo Video Renderer

Deterministic storyboard-to-MP4 renderer used by the `feature-promo-video` workflow (`.helix/workflows/feature-promo-video.yaml`).

Every rendered video uses the required three-part structure:

1. **Intro** — the Helix logo centered with the video title.
2. **Demo** — one scene per showcase view/feature: captured screenshot in a framed card with subtle Ken Burns zoom and an animated caption pill.
3. **Outro** — the Helix logo centered with the closing phrase (default: `Come try the workflows now`).

Frames are rendered in headless Chrome/Edge over the Chrome DevTools Protocol (no Playwright or npm dependencies) and piped as JPEG frames into `ffmpeg`. Every visual state is a pure function of time, so renders are deterministic.

Optional voiceover (`--voiceover edge`) narrates the intro, every scene, and the outro with Microsoft Edge TTS, fits each segment's effective duration to the actual TTS clip length, and ducks the music under speech. The default `--voiceover none` path is unchanged and renders byte-for-byte the same video/audio pipeline as before.

## Requirements

- Node.js 22+ (global `WebSocket` / `fetch`)
- `ffmpeg` and `ffprobe` in `PATH`
- Chrome or Edge installed (auto-discovered, or pass `--browser <path>` / set `CHROME_PATH` or `HELIX_BROWSER_PATH`)
- For `--voiceover edge` only: Python with the [`edge-tts`](https://pypi.org/project/edge-tts/) package (`python -m pip install edge-tts`). The workflow preflight step `check_narration_tools` runs `node scripts/promo-video/generate-promo-narration.mjs --check` conditionally when `voiceover == edge` and fails fast if Python/edge_tts is missing.

## CLI

```bash
node scripts/promo-video/render-promo-video.mjs \
  --storyboard <storyboard.json> \
  --out <out-dir>/<title-slug>.mp4 \
  [--music auto|none|<path>] \
  [--voiceover none|edge] [--voice en-US-AndrewNeural] [--narration-retries 4] \
  [--review-dir <dir>] \
  [--fps 30] [--width 1920] [--height 1080] \
  [--browser <path>] [--keep-temp]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--storyboard <path>` | required | Storyboard JSON (schema below). |
| `--out <path>` | `<storyboard dir>/<title-slug>.mp4` | Output MP4 (H.264 `yuv420p`, `+faststart`). When omitted, `<title-slug>` is derived from `storyboard.title` via `promoFilenameFromTitle` (lowercase kebab-case, accents stripped, non-alphanumeric runs collapsed to `-`, capped at 60 chars on a `-` boundary, fallback `helix-promo-video.mp4`). |
| `--music <auto\|none\|path>` | `auto` | `auto` synthesizes the deterministic tech-forward promo soundtrack via `scripts/promo-video/generate-promo-music.mjs` (118 BPM melodic synthwave groove driven by the storyboard music direction, with the rhythmic drop at the intro/demo cut and a warm pad resolve in the outro); `none` renders silent; `<path>` loops and fades a local `.mp3`/`.wav`/`.m4a` track. |
| `--voiceover <none\|edge>` | `none` | `none` preserves the existing no-narration render exactly. `edge` requires non-empty `intro.narration`, `scene.narration` (every scene), and `outro.narration`; synthesizes Edge TTS clips (cached by voice + rate + text), fits each segment to `max(authored, leadIn + ttsDuration + tail)`, rebuilds the timeline, ducks music under speech with `sidechaincompress`, and loudness-normalizes the narration/mix (`I=-16 LUFS`, `TP=-1.5 dBFS`). Voice-only when `music=none`. |
 | `--voice <id>` | `en-US-AndrewNeural` | Edge TTS voice ID used with `--voiceover edge` (validated format, e.g. `en-GB-SoniaNeural`, `en-US-EmmaMultilingualNeural`). Ignored for `voiceover none`. |
| `--narration-retries <n>` | `4` | Edge TTS retries per clip with `--voiceover edge` (must be a non-negative integer; total attempts = `1 + n`). Failed attempts — non-zero exit, missing output, or empty output — wait with exponential backoff (1.5 s base, doubling, 0-20% jitter, capped at 8 s) before retrying. Successfully synthesized clips remain in `<review-dir>/narration-cache/` and are reused on retry, so only failed clips are re-requested. |
| `--review-dir <dir>` | none | Writes `metadata.json` (ffprobe summary + segments + music direction, plus a `voiceover` block when enabled), extracted `frames/*.png` (intro/demo/outro midpoints on the effective narrated timeline), a labeled `contact-sheet.png`, and the `narration-cache/` clip cache when `voiceover edge`. |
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

### Voiceover (optional, `edge`)

`--voiceover edge --voice <id>` narrates the video using `scripts/promo-video/generate-promo-narration.mjs`:

- Each timed segment (`intro`, every scene, `outro`) needs a spoken `narration`. With `--voiceover none` the narration fields are ignored.
- Clips are synthesized via `python -m edge_tts` (Python resolved as `python` then `python3`), retried up to `--narration-retries` times (default 4, so 5 attempts total) on transient failures with exponential backoff (1.5 s base, doubling, 0-20% jitter, capped at 8 s), converted to 48 kHz stereo 16-bit PCM, and probed with `ffprobe`. An attempt succeeds only when `edge_tts` exits 0 and writes a non-empty MP3.
- Clips are cached by SHA-256 of voice + rate + text in `<review-dir>/narration-cache/` (or the OS temp dir `helix-promo-narration-cache` when no `--review-dir`), so unchanged review iterations do not re-call TTS and previously successful clips are reused when a retry resumes.
- Effective segment duration = `max(authored, 0.25s lead-in + ttsDuration + 0.35s tail)`; the timeline, review frames, contact sheet, music length, and narration WAV are rebuilt from the effective durations. Effective totals over the 240s cap are rejected.
- Audio pipeline: video + music + narration are separate ffmpeg inputs. Music is attenuated and ducked under speech with `sidechaincompress` (restoring level in pauses via `release`), then mixed with narration and loudness/peak-controlled (`loudnorm=I=-16:TP=-1.5:LRA=11`). With `music=none` the narration is the sole audio track, also loudness-normalized. The final MP4 uses AAC 192 kbps stereo.
- `metadata.json` gains a `voiceover` block with mode, voice, rate, lead-in/tail, per-segment text/hash/cache key/cache hit, authored vs effective durations, TTS durations, start/end and clip timestamps, truncation flags, total narrated duration, and audio stream/loudness/peak details. Base `segments` also gain `authoredDurationSeconds`, `ttsDurationSeconds`, `effectiveDurationSeconds`, and `narrationTruncated`.

Standalone helper:

```bash
# Preflight: verify Python + edge_tts + CLI module
node scripts/promo-video/generate-promo-narration.mjs --check

# Synthesize a storyboard's narration (effective timeline) to a 48 kHz stereo WAV
node scripts/promo-video/generate-promo-narration.mjs \
  --storyboard <storyboard.json> --out <narration.wav> \
  [--voice en-US-AndrewNeural] [--rate +0%] [--cache-dir <dir>]
```
The standalone synthesis helper uses the same retry/backoff logic and defaults to 1 retry (2 attempts) when called directly; `render-promo-video.mjs` passes `--narration-retries` (default 4).

## Storyboard schema

```json
{
  "title": "Helix Workflows, End to End",
  "closingPhrase": "Come try the workflows now",
  "theme": "dark",
  "intro": { "durationSeconds": 3.5, "narration": "Meet Helix Workflows." },
  "scenes": [
    {
      "id": "workflow-library",
      "view": "Workflow Library",
      "caption": "Browse, launch, and monitor every repo workflow in one place.",
      "narration": "Open the library to browse, launch, and monitor every workflow.",
      "screenshot": "/abs/path/to/workflow-library.png",
      "durationSeconds": 6.0,
      "zoom": { "from": 1.0, "to": 1.05, "originX": 0.5, "originY": 0.5 }
    }
  ],
  "outro": { "durationSeconds": 3.5, "narration": "Come try the workflows now." },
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
- `intro` and `outro` durations are 1-20 seconds (default 3.5 each); total duration is capped at 240 seconds (effective narrated duration is also checked against this cap).
- `zoom.from` / `zoom.to` are clamped to 0.9-1.3; `originX` / `originY` to 0-1.
- snake_case aliases (`closing_phrase`, `duration_seconds`, `screenshot_path`, `label`, `image`, ...) are accepted.
- `narration` (aliases `narrationText`, `narration_text`) is optional on `intro`, each scene, and `outro`; it is required for every timed segment when `--voiceover edge`. Planner guidance for narrated runs: scenes 4-20 seconds, intro/outro 3-15 seconds, total rendered duration within 15% of the requested `duration_seconds` (150-180s for a 165s run), independent caption ≤95 chars, and spoken-friendly wording without ambiguous initialisms.
- Em-dashes (U+2014) are forbidden in storyboard text, narration, captions, titles, closing text, and reports. `scripts/promo-video/promo-text.mjs` sanitizes any stray U+2014 (and U+2013) before rendering or TTS synthesis, and the workflow runs `scripts/promo-video/check-storyboard-text.mjs --storyboard <storyboard.json>` after `write_storyboard` to fail fast listing offending fields.

## Output

The script prints machine-readable lines:

```text
PROMO_VIDEO_RENDERED <abs mp4 path>
PROMO_VIDEO_DURATION_SECONDS <seconds>
PROMO_VIDEO_FRAMES <count>
PROMO_VIDEO_MUSIC_MODE <auto|none|custom>
PROMO_VIDEO_VOICEOVER_MODE edge                    (voiceover=edge only)
PROMO_VIDEO_VOICEOVER_VOICE <voice id>             (voiceover=edge only)
PROMO_VIDEO_AUDIO <codec sampleRateHz channels | none>
PROMO_VIDEO_REVIEW_METADATA <metadata.json path>   (when --review-dir is set)
PROMO_VIDEO_CONTACT_SHEET <contact-sheet.png path> (when --review-dir is set)
PROMO_VIDEO_REVIEW_FRAMES <comma-separated frame paths>
```

With `voiceover none` the output lines and metadata are identical to the legacy renderer (no new fields).

## Deliverables / review artifacts

- Final MP4 (`<title-slug>.mp4`)
- `review/metadata.json` — render + probe, segments, music metadata, and optional `voiceover` details
- `review/frames/*.png` + `review/contact-sheet.png` — sampled on the effective timeline
- `review/narration-cache/*.mp3` + `*.48k.wav` — deterministic narration clip cache (voiceover `edge`, ephemeral OS temp cache when no review dir)

## Tests

```powershell
pnpm exec vitest run scripts/promo-video/render-promo-video.test.mjs scripts/promo-video/generate-promo-narration.test.mjs scripts/promo-video/generate-promo-music.test.mjs scripts/promo-video/promo-text.test.mjs scripts/promo-video/check-storyboard-text.test.mjs
```

Rendered MP4s, WAVs, and review artifacts are outputs; do not commit them.
