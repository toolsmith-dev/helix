# Helix Social-Media Video Production & QA Pipeline

A repeatable, single-command production pipeline in `promo/` that turns `promo/src/design/cues.json` into broadcast- and social-media-ready MP4s, cover thumbnails, storyboard contact sheets, 9:16 safe-zone proofs, and an automated QA compliance report.

## Quick Start

All commands run from `promo/`:

```bash
cd promo

# 1. Produce ALL 4 primary social cuts end-to-end (audio -> master -> render -> encode -> thumbnails -> QA)
npm run produce

# 2. Fast 50%-scale preview iteration (rapid visual & timing check)
npm run produce:preview

# 3. Target specific cut(s)
node scripts/pipeline.mjs --target captain-16x9
node scripts/pipeline.mjs --target captain-16x9,captain-9x16
npm run produce:captain-workflow
node scripts/pipeline.mjs --target simple-vs-advanced --preview
node scripts/pipeline.mjs --target promo-16x9 --skip-audio

# 3b. Captain Workflow (40s 6-Act) UI capture & audio only
npm run capture-ui:captain-workflow
npm run audio:captain-workflow

# 4. Run automated QA verification only on existing renders
npm run qa

# 5. Run pipeline/cue-sheet/QA unit tests & TypeScript typecheck
npm test
npm run typecheck
```

## Pipeline Architecture

Every timing cue, section boundary, safe zone, and loudness target flows from a single source of truth: **`promo/src/design/cues.json`**.

```
promo/src/design/cues.json  (Single Source of Truth)
        │
        ├──► [1] Audio & Stem-Mix Engine (generate-audio.mjs / generate-captain-audio.mjs)
        │         • 48 kHz PolyBLEP / SVF / Hadamard shimmer reverb + Apple/Linear UI foley
        │         • Optional external studio/AI stems from promo/assets/stems/
        │         • Two-pass FFmpeg EBU R128 mastering (-14.0 LUFS, <= -1.0 dBTP, 48 kHz 16-bit WAV)
        │         • Emits promo/public/audio/cue-sheet.json
        │
        ├──► [2] Remotion v4 Render (src/index.ts -> out/.intermediates/<slug>.raw.mp4)
        │         • Master intermediate: CRF 12, yuv420p (Preview: 50% scale, CRF 22)
        │
        ├──► [3] FFmpeg Social Delivery Encode (out/<slug>.mp4)
        │         • H.264 High Profile Level 4.2, yuv420p, CRF 16 (-preset slow)
        │         • Explicit BT.709 container + x264 VUI color metadata
        │         • -movflags +faststart (moov atom before mdat)
        │         • Single-generation 320 kbps AAC 48 kHz stereo muxed straight from mastered WAV
        │
        ├──► [4] Thumbnails & Visual QA Proofs
        │         • out/thumbnails/<slug>-thumb.png (hero cover frame)
        │         • out/qa/<slug>-contact-sheet.png (4x3 12-frame storyboard)
        │         • out/qa/<slug>-safe-zones.png (TikTok/Reels/Shorts overlay for 9:16 cuts)
        │
        └──► [5] Automated QA Gate (scripts/qa-verify.mjs -> out/qa/qa-report.json)
                  • Asserts duration, FPS, resolution, codec/profile, BT.709 tags, faststart,
                    AAC 48 kHz, -14.0 +/- 1.0 LUFS, <= -1.0 dBTP, and non-black frames.
                  • Exits non-zero if any check fails.
```

## Target Matrix

| Target Key | Composition ID | Resolution | Duration | Audio Track | Output File | Hero Thumb |
| --- | --- | --- | --- | --- | --- | --- |
| `captain-16x9` | `HelixCaptainBlissLandscape` | `1920x1080` | `18.0s` (540f) | `audio/captain-bliss.wav` | `out/helix-captain-bliss-16x9.mp4` | `13.5s` |
| `captain-9x16` | `HelixCaptainBlissVertical` | `1080x1920` | `18.0s` (540f) | `audio/captain-bliss.wav` | `out/helix-captain-bliss-9x16.mp4` | `13.5s` |
| `captain-workflow-16x9` | `HelixCaptainWorkflowLandscape` | `1920x1080` | `40.0s` (1200f) | `audio/captain-workflow.wav` | `out/helix-captain-workflow-16x9.mp4` | `29.5s` |
| `captain-workflow-9x16` | `HelixCaptainWorkflowVertical` | `1080x1920` | `40.0s` (1200f) | `audio/captain-workflow.wav` | `out/helix-captain-workflow-9x16.mp4` | `29.5s` |
| `simple-vs-advanced` | `HelixSimpleVsAdvanced` | `1920x1080` | `24.0s` (720f) | `audio/simple-vs-advanced.wav` | `out/helix-simple-vs-advanced-16x9.mp4` | `14.5s` |
| `simple-vs-advanced-9x16` | `HelixSimpleVsAdvancedVertical` | `1080x1920` | `24.0s` (720f) | `audio/simple-vs-advanced.wav` | `out/helix-simple-vs-advanced-9x16.mp4` | `14.5s` |
| `promo-16x9` | `HelixPromoLandscape` | `1920x1080` | `78.0s` (2340f) | `audio/soundtrack.wav` | `out/helix-promo-16x9.mp4` | `65.5s` |
| `promo-9x16` *(optional)* | `HelixPromoVertical` | `1080x1920` | `78.0s` (2340f) | `audio/soundtrack.wav` | `out/helix-promo-9x16.mp4` | `65.5s` |

`--target all` produces the primary cuts (`captain-16x9`, `captain-9x16`, `simple-vs-advanced`, `simple-vs-advanced-9x16`, `promo-16x9`). Pass `--target captain-workflow-16x9,captain-workflow-9x16` (or `npm run produce:captain-workflow`) for the 40s 6-act Captain Workflow promo, or `--target promo-9x16` for the vertical cut of the full 78s promo.

## CLI Options (`scripts/pipeline.mjs`)

| Flag | Description |
| --- | --- |
| `--target, -t <list>` | One or more comma-separated target keys, or `all` (default: `all`). |
| `--preview` | Fast iteration mode: 50% resolution scale, CRF 22, `-preset veryfast`. |
| `--skip-audio` | Reuse existing mastered WAVs in `promo/public/audio/`. |
| `--skip-render` | Skip Remotion render/encode; regenerate thumbnails, contact sheets, and QA on existing MP4s. |
| `--qa-only` | Run automated QA verification only and write `out/qa/qa-report.json`. |
| `--out-dir <path>` | Override output directory (default: `promo/out`). |

## Delivery & Broadcast Specifications

### Video (Social Delivery)
- **Codec / Profile**: H.264 (`libx264`), High Profile (`-profile:v high -level:v 4.2`)
- **Pixel Format**: `yuv420p`
- **Frame Rate**: `30 fps` (constant)
- **Quality**: CRF `16` (`-preset slow`) for final delivery; CRF `22` (`-preset veryfast`) for `--preview`
- **Color Metadata**: Explicit `bt709` (`-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv` + x264 VUI params)
- **Streaming**: `-movflags +faststart` (verified by ISO BMFF box parser: `moov` precedes `mdat`)

### Audio (EBU R128 Mastered)
- **Master WAV**: `48,000 Hz`, 16-bit signed PCM stereo with TPDF triangular dither
- **Delivery Stream**: Single-generation `320 kbps AAC` (`48 kHz`, stereo) muxed directly from the mastered WAV (avoids double-AAC generation loss)
- **Loudness**: `-14.0 LUFS` (`+/- 1.0 LU` tolerance) — ideal for YouTube, X/Twitter, LinkedIn, Instagram Reels, TikTok, and Shorts
- **True Peak Ceiling**: `<= -1.0 dBTP` (zero inter-sample clipping)
- **Dynamic Range (LRA)**: `4.5 – 9.0 LU`

### 9:16 Vertical Safe Zones (`cues.json`)
To prevent UI overlays on TikTok, Instagram Reels, and YouTube Shorts from covering headlines or buttons, all 9:16 compositions keep interactive UI and captions inside:
- **Top**: `220 px` clear (status bar / Following-ForYou header)
- **Bottom**: `360 px` clear (captions / audio ticker / CTA)
- **Left**: `56 px` clear
- **Right**: `120 px` clear (like / comment / share rail)

Every 9:16 pipeline run automatically generates `out/qa/<slug>-safe-zones.png` with semi-transparent red/amber danger zones and an emerald safe-area border for visual sign-off.

## External Studio / AI Stem Drop-In

By default, `npm run audio` synthesizes all three 48 kHz soundtracks procedurally with zero external assets. To swap in studio-produced or AI-generated music while keeping all frame-accurate UI foley/SFX, Chaos -> Exhale silence gates, dynamic SFX ducking, and EBU R128 mastering:

1. Drop `.wav`, `.flac`, `.aiff`, `.mp3`, `.m4a`, or `.ogg` stems into `promo/assets/stems/`:
   - Full-track stems: `captain-bliss.wav`, `captain-workflow.wav`, `simple-vs-advanced.wav`, `soundtrack.wav`
   - Split Chaos + Bliss stems: `captain-bliss.chaos.wav` + `captain-bliss.bliss.wav` (or `captain-workflow.chaos.wav` + `captain-workflow.bliss.wav`, `simple-vs-advanced.chaos.wav` + `simple-vs-advanced.bliss.wav`)
2. Run `npm run produce` (or `npm run audio`).
3. The audio engine automatically resamples to 48 kHz stereo, aligns to `cues.json`, ducks music under cue-locked SFX, masters to `-14.0 LUFS / <= -1.0 dBTP`, and records `"musicSource": "external-stem"` in `promo/public/audio/cue-sheet.json`.

See `promo/assets/stems/README.md` for full stem naming details.

## Automated QA Gates (`scripts/qa-verify.mjs`)

Every run exits **non-zero** if any of the following checks fail on any targeted MP4:
1. **Duration** within `+/- 0.15s` of `cues.json` `durationSeconds`.
2. **FPS** within `+/- 0.05` of `30 fps`.
3. **Resolution** matches exact target dimensions (`1920x1080` or `1080x1920`; or 50% scaled when `--preview` is passed).
4. **Codec / Profile / Pixel Format**: `h264`, `High` profile, `yuv420p`.
5. **BT.709 Color Tags**: `color_space`, `color_primaries`, and `color_transfer` all equal `bt709`.
6. **Faststart**: `moov` box appears before `mdat` box in the MP4 container.
7. **Audio Stream**: `aac`, `48000 Hz`, `2` channels, `>= 256 kbps` (pipeline encodes at `320 kbps`).
8. **Loudness & True Peak**: Integrated loudness `-14.0 +/- 1.0 LUFS` and True Peak `<= -1.0 dBTP` via FFmpeg `ebur128=peak=true`.
9. **Non-Black Frames**: No continuous black screen `>= 1.5s` and total black frames `< 15%` of duration via FFmpeg `blackdetect`.
