# Helix Promo Video Renderer

Deterministic storyboard-to-MP4 renderer used by the `feature-promo-video` workflow (`.helix/workflows/feature-promo-video.yaml`).

Every rendered video uses the required three-part structure:

1. **Intro** — the Helix logo centered with the video title.
2. **Demo**: one scene per showcase view/feature. The `feature-promo-video` workflow plans the exact capture list in its `plan` stage (`capture-plan.json` plus an optional per-run `custom-flows.mjs`), records genuine live UI clips with `capture-live-demo.mjs`, and renders each demo scene from a `clip` recording inside the framed scene card with an animated caption pill (the renderer extracts the clip frames at the output fps and swaps them per frame). Legacy screenshot storyboards still render without `--require-clips`; the workflow passes `--require-clips` so screenshot scenes are rejected.
3. **Outro** — the Helix logo centered with the closing phrase (default: `Come try the workflows now`).

Frames are rendered in headless Chrome/Edge over the Chrome DevTools Protocol (no Playwright or npm dependencies) and piped as JPEG frames into `ffmpeg`. Every visual state is a pure function of time, so renders are deterministic.

Optional voiceover (`--voiceover edge`) narrates the intro, every scene, and the outro with Microsoft Edge TTS, fits each segment's effective duration to the actual TTS clip length, and ducks the music under speech. The default `--voiceover none` path is unchanged and renders byte-for-byte the same video/audio pipeline as before.

## Requirements

- Node.js 22+ (global `WebSocket` / `fetch`)
- `ffmpeg` and `ffprobe` in `PATH`
- Chrome or Edge installed (auto-discovered, or pass `--browser <path>` / set `CHROME_PATH` or `HELIX_BROWSER_PATH`)
- For `--voiceover edge` only: Python with the [`edge-tts`](https://pypi.org/project/edge-tts/) package (`python -m pip install edge-tts`). The workflow preflight step `check_narration_tools` runs `node scripts/promo-video/generate-promo-narration.mjs --check` conditionally when `voiceover == edge` and fails fast if Python/edge_tts is missing. The `check_narration_cache` step then populates `<artifactsDir>/promo-video/review/narration-cache/` with `--ensure-cache` before the render runs.

## CLI

```bash
node scripts/promo-video/render-promo-video.mjs \
  --storyboard <storyboard.json> \
  --out <out-dir>/<title-slug>.mp4 \
  [--music auto|none|<path>] \
  [--voiceover none|edge] [--voice en-US-AndrewNeural] [--narration-retries 7] \
  [--review-dir <dir>] \
  [--fps 30] [--width 1920] [--height 1080] [--workers 1] \
  [--browser <path>] [--require-clips] [--keep-temp]
```

| Flag | Default | Description |
| --- | --- | --- |
| `--storyboard <path>` | required | Storyboard JSON (schema below). |
| `--out <path>` | `<storyboard dir>/<title-slug>.mp4` | Output MP4 (H.264 `yuv420p`, `+faststart`). When omitted, `<title-slug>` is derived from `storyboard.title` via `promoFilenameFromTitle` (lowercase kebab-case, accents stripped, non-alphanumeric runs collapsed to `-`, capped at 60 chars on a `-` boundary, fallback `helix-promo-video.mp4`). |
| `--music <auto\|none\|path>` | `auto` | `auto` synthesizes the deterministic tech-forward promo soundtrack via `scripts/promo-video/generate-promo-music.mjs` (118 BPM melodic synthwave groove driven by the storyboard music direction, with the rhythmic drop at the intro/demo cut and a warm pad resolve in the outro); `none` renders silent; `<path>` loops and fades a local `.mp3`/`.wav`/`.m4a` track. |
| `--voiceover <none\|edge>` | `none` | `none` preserves the existing no-narration render exactly. `edge` requires non-empty `intro.narration`, `scene.narration` (every scene), and `outro.narration`; synthesizes Edge TTS clips (cached by voice + rate + text), fits each segment to `max(authored, leadIn + ttsDuration + tail)`, rebuilds the timeline, ducks music under speech with `sidechaincompress`, and loudness-normalizes the narration/mix (`I=-16 LUFS`, `TP=-1.5 dBFS`). Voice-only when `music=none`. |
 | `--voice <id>` | `en-US-AndrewNeural` | Edge TTS voice ID used with `--voiceover edge` (validated format, e.g. `en-GB-SoniaNeural`, `en-US-EmmaMultilingualNeural`). Ignored for `voiceover none`. |
| `--narration-retries <n>` | `7` | Edge TTS retries per clip with `--voiceover edge` (must be a non-negative integer; total attempts = `1 + n`). Failed attempts (non-zero exit, missing output, or empty output) wait with exponential backoff (1.5 s base, doubling, 0-20% jitter, capped at 30 s) before retrying. Successfully synthesized clips remain in `<review-dir>/narration-cache/` and are reused on retry, so only failed clips are re-requested. |
| `--review-dir <dir>` | none | Writes `metadata.json` (ffprobe summary + segments + music direction, plus a `voiceover` block when enabled), extracted `frames/*.png` (intro/demo/outro midpoints on the effective narrated timeline), a labeled `contact-sheet.png`, and the `narration-cache/` clip cache when `voiceover edge`. |
| `--fps <n>` | `30` | Frames per second (10-60). |
| `--width` / `--height` | `1920` / `1080` | Output dimensions (even integers; 16:9 is rendered at native stage scale, other sizes letterbox the 1920x1080 stage). |
| `--workers <n>` | `1` | Number of parallel frame-range workers (positive integer, clamped to the frame count). With more than one worker the renderer splits the frame timeline into balanced contiguous ranges; each worker launches its own headless Chrome/Edge against the same `render.html` and its own ffmpeg video-only segment encoder with closed GOPs; the final pass concatenates segments with `-c copy` and muxes the same music/narration/ducking/loudness pipeline (same H.264 yuv420p params, AAC 48 kHz, duration, and loudness). `--workers 1` keeps the original single-browser/single-ffmpeg path. |
 | `--browser <path>` | auto | Explicit Chrome/Edge/Chromium executable. |
 | `--require-clips` | off | Require every demo scene to use a live `clip`; storyboards containing static `screenshot` scenes are rejected. The `feature-promo-video` workflow passes this flag in both render and post-fix checks. |
 | `--keep-temp` | off | Keep the temporary render HTML/music directory for debugging. |

**Review hygiene and iteration archive:** with `--review-dir`, each render first removes stale `frames/frame-*.png` files (only that filename pattern), then archives any existing `review/metadata.json` plus the storyboard as `iterations/iteration-<N>/metadata.json` and `iterations/iteration-<N>/storyboard.json` beside the review directory (N = count of existing `iteration-*` directories + 1); the MP4 is never copied into the archive. The new `metadata.json` records `iteration` and `iterationsArchiveDir`. The renderer also captures JPEG frames with `Page.captureScreenshot` `optimizeForSpeed: true` at quality 85 and runs decode verification plus loudness measurement concurrently while keeping temp-file output and atomic publish.

### Music

There is no AI music generator in the repo; the workflow uses **Neon's music direction** as creative guidance and produces audio deterministically:

- `auto` — `scripts/promo-video/generate-promo-music.mjs` synthesizes a royalty-free stereo 16-bit WAV (118 BPM 4/4 tech-forward melodic synthwave driven by the storyboard's `music` direction: rising pad/arp intro with a soft downbeat hit at the intro/demo cut, continuous groove with ping-pong 16th arpeggio, soft four-on-the-floor kick + muted clap/rim, shaker hats, sub/mid bass pulse, Rhodes-style e-piano stabs, airy pad, and an 8-bar lead hook with echo; subtle lift in the final ~20s and 1-bar fills every 8 bars; warm Cmaj9 -> Cmaj7 pad/e-piano resolve with a cosine fade-out), muxed as 192 kbps AAC. The storyline syncs to the timeline automatically; the music stays swap-able via `--music <path>`.
- custom path — the local track is looped if shorter than the video, faded in/out, and muxed as AAC.
- `none` — video-only MP4 with no audio stream.

To use a studio/AI-generated track, render with `--music <path>` (the workflow's `music` input accepts `auto`, `none`, or a path).

### Voiceover (optional, `edge`)

`--voiceover edge --voice <id>` narrates the video using `scripts/promo-video/generate-promo-narration.mjs`:

- Each timed segment (`intro`, every scene, `outro`) needs a spoken `narration`. With `--voiceover none` the narration fields are ignored.
- Clips are synthesized via `python -m edge_tts` (Python resolved as `python` then `python3`), retried up to `--narration-retries` times (default 7, so 8 attempts total) on transient failures with exponential backoff (1.5 s base, doubling, 0-20% jitter, capped at 30 s), converted to 48 kHz stereo 16-bit PCM, and probed with `ffprobe`. An attempt succeeds only when `edge_tts` exits 0 and writes a non-empty MP3.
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

# Cache-only preflight: ensure/synthesize every cached clip without writing a WAV
node scripts/promo-video/generate-promo-narration.mjs \
  --storyboard <storyboard.json> --cache-dir <review-dir>/narration-cache \
  --voice en-US-AndrewNeural --ensure-cache
```
The standalone synthesis helper uses the same retry/backoff logic and defaults to 7 retries (8 attempts, 1.5 s base, 30 s cap) when called directly; `render-promo-video.mjs` passes `--narration-retries` (default 7). The `feature-promo-video` workflow runs `check_narration_cache` with `--ensure-cache` between `check_storyboard_text` and `render_promo_video` when `voiceover == edge`, so transient Edge TTS throttling retries the small cached preflight step instead of the full Chrome + ffmpeg render.

## Storyboard plan preflight

Run the deterministic preflight before rendering to catch storyboard plan problems in seconds instead of after a full Chrome + ffmpeg render:

```bash
node scripts/promo-video/check-storyboard-plan.mjs \
  --storyboard <storyboard.json> \
  --manifest <out-dir>/live-clips/manifest.json \
  [--voiceover auto|none|edge] [--voice en-US-AndrewNeural] [--json]
```

It exits 0 when the plan is valid and non-zero otherwise. It validates:
- every scene has a live `clip` listed in the live-clips manifest;
- every scene has `trimStartSeconds < trimEndSeconds`, both inside the manifest `clipDurationSeconds`;
- `durationSeconds` fits inside the trim window;
- when narration is active (`--voiceover edge`, or `--voiceover auto` with narration text), the estimated TTS duration (word count at 2.4 words/sec plus the renderer 0.25s lead-in and 0.35s tail constants) and the effective scene midpoint fit inside the trim window. Failures name the scene id, authored duration, estimated duration, and trim window. Use `--json` for a machine-readable summary.

## Live capture system

`scripts/promo-video/capture-live-demo.mjs` records genuine live UI demos of the built app through headless Chrome/Edge CDP (zero Playwright, zero npm dependencies). A flow registry, `scripts/promo-video/live-demo-flows.mjs`, maps requested promo views/features to deterministic scripted flows; each flow gets a fresh seeded QA mock scenario, a fresh headless browser profile, real CDP input events (`Input.dispatchMouseEvent`, `Input.insertText`, `Input.dispatchKeyEvent`), a synthetic cursor plus click-ripple overlay, and `Page.startScreencast` frame capture.

### Simple mode default rule

Every live demo flow starts and stays in **Simple mode** by default: the default Helix experience for an overview video. Capture seeds `uiMode: "simple"` deterministically in both the browser (`localStorage.helix_settings` via `buildBrowserSeedScript`) and the QA mock scenarios (`live-overview`, `live-context-switch`), and verifies the Simple mode bar is present before `Page.startScreencast` begins (switching via `ui-mode-simple` only as a fallback for external `--url` backends; failing loudly if Simple mode cannot be reached).

Only switch to Advanced mode when the specific feature being demonstrated genuinely requires an Advanced-only interaction. Do not leave Simple mode for features that already work there: Simple mode has the view switcher for Chat, Mission Control, Workflows, Inbox, PRs, and Issues; the Captain threads switcher and workstreams drawer; Settings from the Helix app menu; the `/browse` command for the integrated browser; and the Simple session toolbar expand toggle (`simple-expand-controls-toggle`) for terminal and other session tools. Browser and terminal flows stay in Simple mode: the browser flow runs `/browse` from the Simple Captain composer, and the terminal flow expands the Simple session toolbar instead of changing app modes. No current registered flow sets `requiresAdvanced`; a future flow that truly needs Advanced mode must set `requiresAdvanced: true` plus `advancedReason`, call `driver.withAdvancedMode(async () => { ... })` for only the Advanced-only steps, and return to Simple mode afterwards when sensible (`returnsToSimple`, default `true`).

### Usage

```bash
# Capture flows for an overview from a comma-separated views list
node scripts/promo-video/capture-live-demo.mjs \
  --out <capture-dir> --views "Unified Chat, Captain, Mission Control, Workflows, Inbox, PRs/Issues, Automations, Skills/Macros, Memory, Browser, Terminal/Worktrees, Remote Workers, Agent connections, Appearance & Theme Generator" \
  --theme dark --fps 30 --pace 0.9

# Capture one or more flows by id or alias
node scripts/promo-video/capture-live-demo.mjs --out <capture-dir> --flow context-switch

# Capture from a planner-authored capture plan (with optional per-run custom flows)
node scripts/promo-video/capture-live-demo.mjs \
  --out <capture-dir> --plan <artifacts>/promo-video/capture-plan.json \
  --flows-module <artifacts>/promo-video/custom-flows.mjs \
  --theme dark --fps 30

# Discover available flows, aliases, and milestones as JSON
node scripts/promo-video/capture-live-demo.mjs --list-flows --json

# Discover available flows and aliases (human-readable listing)
node scripts/promo-video/capture-live-demo.mjs --list-flows

# Capture every registered flow (QA sweep)
node scripts/promo-video/capture-live-demo.mjs --out <capture-dir> --all
```

Flags: `--out <dir>`, `--plan <path>` (JSON capture plan), `--flows-module <path>` (per-run ESM custom flows module), `--views <list>`, `--flow <id[,id...]>`, `--all`, `--list-flows`, `--json` (with `--list-flows`), `--theme <dark|light>` (default `dark`), `--fps <n>` (default `30`), `--pace <n>` (default `1`, scales pauses and cursor movement), `--viewport <WxH>` (default `1440x900`), `--device-scale-factor <n>` (default `1.2`), `--no-stills`, `--scenario <name>` (override the scenario for all flows), `--url <existing-app-url>` (skip spawning the mock server), `--browser <path>`.

`--views` splits on commas/newlines/semicolons, resolves each entry against flow ids, slugs, views, and aliases (case-insensitive, punctuation-normalized), supports combined phrases that map to multiple flows (for example `Appearance & Theme Generator` resolves to `appearance` and `theme-generator`, and `Terminal/Worktrees` resolves to `terminal` and `worktrees`), deduplicates repeated flows while preserving order, and fails loudly with the unmatched entry names when nothing matches. `--flow` accepts flow ids or exact aliases. When `--flows-module` is provided, `--views`, `--flow`, `--all`, and `--plan` resolve against the merged custom + built-in registry. `--plan` cannot be combined with `--views`, `--flow`, or `--all`.

### Flow registry

Defined in `scripts/promo-video/live-demo-flows.mjs`; runners live under `scripts/promo-video/live-flows/`.

| Flow id | View | Scenario | Mode | Default clip | Aliases (examples) |
| --- | --- | --- | --- | --- | --- |
| `context-switch` | Live Context Switch | `live-context-switch` | Simple | 16s | model handoff, switch models |
| `chat` | Unified Chat & Workspace Sessions | `live-overview` | Simple | 8s | chat, workspace sessions |
| `captain` | Captain & Workspace Captain | `live-overview` | Simple | 7s | workspace captain, active workstreams |
| `mission-control` | Mission Control | `live-overview` | Simple | 7s | mission control board |
| `workflows` | Workflows: Library, Editor & Run | `live-overview` | Simple | 10s | workflow library, workflow editor |
| `inbox` | Inbox & Needs Attention | `live-overview` | Simple | 7s | needs attention, approvals |
| `source-control` | Pull Requests & Issues | `live-overview` | Simple | 8s | PRs/Issues, issues and work items |
| `automations` | Automations & Webhooks | `live-overview` | Simple | 7s | scheduled tasks, webhooks |
| `skills-macros` | Skills & Chat Macros | `live-overview` | Simple | 8s | agent skills, chat macros |
| `memory` | Memory Explorer | `live-overview` | Simple | 8s | memory explorer |
| `browser` | Integrated Browser | `live-overview` | Simple (`/browse` command) | 8s | browser panel |
| `terminal` | Terminal | `live-overview` | Simple (expanded session tools) | 6s | terminals, pty |
| `worktrees` | Worktrees | `live-overview` | Simple | 7s | worktree storage |
| `remote-workers` | Remote Workers | `live-overview` | Simple (Settings) | 6s | worker nodes |
| `agent-connections` | Agent Connections | `live-overview` | Simple (Settings) | 6s | acp agents, agents |
| `appearance` | Appearance Settings | `live-overview` | Simple (Settings) | 7s | theme presets, color mode, accent color |
| `theme-generator` | Theme Generator | `live-overview` | Simple (Settings) | 10s | ai theme designer, custom themes |

Scenarios come from `scripts/qa-mock-server.mjs`:

- `live-context-switch` seeds Simple mode, a Workspace Captain (`cap-switch`), the model handoff chat (`switch-demo`) exposed through the Captain workstreams drawer, and handoff RPC routes for the context-switch flow.
- `live-overview` seeds Simple mode, reuses the default seeded QA workspace data, exposes the seeded follow-up chat (`overview-chat`) through the Workspace Captain workstreams drawer, and adds focused mock data and routes needed for deterministic overview interactions: open pull requests and issues (list, detail, diffs), scheduled and webhook automations (list, toggle, runs, trigger), chat macros, agent skills, memory config/context/list/retain, `generate_custom_theme` for the AI Theme Designer, a rendered mock browser viewport screenshot and cursor state for `browser_open`/`browser_get_state`, and simulated PowerShell PTY sessions (`pty_create`, `pty_get_scrollback`, `pty_list`, `pty_close`). Product UI code is unchanged.

### Capture planning and per-run custom flows

`capture-live-demo.mjs --plan <path> --flows-module <path>` lets the planner decide the exact recording list before capture and extend or replace flows for a single run without editing tracked files.

Plan JSON schema (`capture-plan.json`):

```json
{
  "clips": [
    {
      "flow": "chat",
      "scenario": "live-overview",
      "pace": 0.9,
      "aliases": ["custom opener alias"],
      "trimStartSeconds": 0.5,
      "trimEndSeconds": 8.0,
      "label": "Unified Chat",
      "note": "Story opener"
    }
  ],
  "unsupported": [
    { "view": "Requested feature", "reason": "No live flow can demonstrate it" }
  ]
}
```

- `clips` is required and non-empty; entries capture in the exact array order. Each entry needs `flow` (flow id, alias, slug, or view); `scenario`, `pace` (0.25-3), `aliases`, `trimStartSeconds`, `trimEndSeconds`, `label`, and `note` are optional per-clip overrides. `trimStartSeconds` and `trimEndSeconds` must be non-negative and ordered when both are present.
- Plan entries resolve through the built-in flow registry merged with the `--flows-module` custom flows; a custom flow with the same `id` overrides the built-in for that run. Unknown plan flows, duplicate flows, and invalid per-clip overrides fail fast before any browser or mock server launches.
- `unsupported` entries (strings or `{ view, reason }` objects) are propagated to the combined manifest `unsupported_views` alongside their reasons.
- Legacy `--views`, `--flow`, and `--all` behavior is unchanged. When `--plan` is given, the plan is authoritative and the capture stage must not invent its own flow list.

Per-run custom flows are authored with the exported helpers in `scripts/promo-video/live-demo-flows.mjs`:

- `defineLiveFlow({ id, slug, view, scenario, description, aliases, defaultDurationSeconds, requiresAdvanced, advancedReason, returnsToSimple, milestones, run })` validates and normalizes one flow. `id` is required (lowercase letters, digits, hyphens); `slug` defaults to `id`; `view`, `scenario`, and `run({ driver, cdp, theme, flow })` are required; `description` defaults to `view`, `aliases` and `milestones` default to `[]`, `defaultDurationSeconds` defaults to `8`, and `returnsToSimple` defaults to `true`. Every flow is stamped with `entryMode: "simple"`. `requiresAdvanced: true` requires a non-empty `advancedReason`; otherwise `advancedReason` normalizes to `null`. `milestones` is an optional string array of beat names used for planning.
- `createLiveFlowRegistry(extraFlows)` merges custom flows over the built-ins and returns a per-run registry (`flows`, `getFlow`, `resolveFlowsForViews`, `listFlows`, `isCustom`, `formatListing`). A custom flow with an existing `id` overrides the built-in for this run only; omitting `run` reuses the built-in runner (metadata-only override). Invalid definitions and slug collisions throw with a clear `Invalid live flow ...` error.
- `loadFlowsModule(path)` imports a per-run ESM module whose default export (or named `flows` export) is an array of flow definitions. Modules can import the helpers with a `file://` URL such as `import { defineLiveFlow } from "file:///C:/dev/helix-acp/scripts/promo-video/live-demo-flows.mjs";` or a computed relative `./` import from the artifacts directory; Node ESM requires a `file://` URL for absolute Windows paths. Invalid modules or invalid flows fail fast.
- `resolvePlanFlows(plan, registry)` resolves plan entries in explicit order; `validateCapturePlan(plan)` validates the plan shape.

A per-run module looks like:

```js
import { defineLiveFlow } from "file:///C:/dev/helix-acp/scripts/promo-video/live-demo-flows.mjs";

export default [
  defineLiveFlow({
    id: "custom-smoke",
    slug: "custom-smoke",
    view: "Custom Smoke Flow",
    scenario: "live-overview",
    description: "Short custom sequence for this run",
    aliases: ["smoke custom"],
    defaultDurationSeconds: 6,
    milestones: ["open", "result"],
    run: async ({ driver }) => {
      await driver.clickSelector('[data-testid="simple-mode-bar"]');
      await driver.hold(500, "open");
      await driver.hold(500, "result");
    },
  }),
];
```

`--list-flows --json` prints the merged flow metadata as a JSON array (id, slug, view, scenario, description, aliases, defaultDurationSeconds, requiresAdvanced, advancedReason, returnsToSimple, milestones, entryMode, custom) for planning. The human-readable `--list-flows` listing format is unchanged (it includes custom flows when `--flows-module` is provided).

In the `feature-promo-video` workflow, the `plan` stage step `plan_capture_shots` (role `video_planner`, no worktree) runs `node scripts/promo-video/capture-live-demo.mjs --list-flows --json`, writes `${{ run.artifactsDir }}/promo-video/capture-plan.json`, and only when a requested view/state is not covered by a built-in flow or needs an exact custom interaction sequence writes `${{ run.artifactsDir }}/promo-video/custom-flows.mjs`. The workflow's optional `instructions` input supplies free-text per-view direction to `plan_capture_shots` (treated as requirements for flow choice, custom flows, trimming, and ordering; instructions win for the referenced view, and unreachable states become per-run custom flows or `unsupported` entries with reasons), is verified by `capture_live_clips` for each instruction-covered view, and is honored by `write_storyboard` in scene order, captions, narration, and trims. Empty `instructions` leave planning, capture, and storyboard behavior exactly as before with no placeholder artifacts. The `capture_live_clips` step then runs `capture-live-demo.mjs --out ... --plan <plan_path> --theme <theme> --fps 30` plus `--flows-module <flows_module_path>` when provided.

### Outputs and manifest

For each flow, the capture engine cleans and recreates `<out>/<slug>/`:

- `live-clip.mp4`: constant-fps 1920x1080 H.264 clip (no audio) encoded from the real screencast frames.
- `capture-manifest.json`: flow/view/slug, scenario, theme, `entryMode` (`simple`), `finalMode`, `modePolicy` (`requiresAdvanced`, `advancedReason`, `returnsToSimple`), capture settings (viewportCss, deviceScaleFactor, fps, pace), raw and output frame counts, clip probe, interaction `milestones`, suggested trim (`trimStartSeconds`, `trimEndSeconds`, `durationSeconds`, `suggestedTrim`), `stills`, and `contactSheet`.
- `raw-frames/`: the original variable-cadence screencast JPEGs.
- `stills/still-01.jpg` ... `still-04.jpg` plus `contact-sheet.jpg`: representative frames sampled across the suggested trim for planner/reviewer inspection (`--no-stills` skips these).

The combined `<out>/manifest.json` records `entryMode: "simple"`, `theme`, viewport/fps/pace settings, and a `clips` array (one entry per flow) with `flow`, `view`, `slug`, `scenario`, `entryMode`, `finalMode`, `modePolicy`, `custom` (`true` when the clip uses a flow from the per-run custom module, including metadata-only overrides), `clip` (absolute path), `relativeClipPath`, `captureManifest`, `clipDurationSeconds`, `trimStartSeconds`, `trimEndSeconds`, `durationSeconds`, `suggestedTrim`, `probe`, `milestones`, `stills`, and `contactSheet`, plus `unsupported_views`. Plan-captured runs also record top-level `plannedBy: "plan"` and `planPath`, per-clip `pace`, optional `label`/`note`/`aliases` from the plan, and `trimOverridden` plus `trimOverride` when the plan supplied `trimStartSeconds` or `trimEndSeconds`. Plan trim overrides replace the suggested trim in `trimStartSeconds`/`trimEndSeconds`/`durationSeconds` (clamped to the actual clip duration); the original suggestion stays in `suggestedTrim`. Per-flow `capture-manifest.json` files record the same `plannedBy`, `custom`, label/note/aliases, and trim override fields.

Suggested trim calculation (`computeSuggestedTrim`): start at the first milestone minus 1.4s lead-in, end at the last milestone plus 0.5s tail, clamped to the clip and widened to at least 1s if needed; flows with no milestones keep the full clip. Trim windows are suggestions: the planner can choose any `trimStartSeconds` / `trimEndSeconds` inside the clip as long as `durationSeconds` fits inside the trim range.

### Adding a flow

1. Create `scripts/promo-video/live-flows/<name>.mjs` exporting an async `run({ driver, cdp, theme, flow })` function. Use the driver helpers (`clickSelector`, `clickText`, `clickAriaLabel`, `typeInto`, `typeText`, `waitForSelector`, `waitForText`, `waitForExpression`, `waitForGone`, `ensureVisible`, `scrollSelectorIntoView`, `hold`, `mark`, `pressKey`). Mark the first meaningful state and the final result with `driver.hold(ms, "milestone-name")` so trim suggestions and reviewer inspection line up with actual interactions.
2. Start the flow in Simple mode. Prefer Simple mode surfaces: the Simple view switcher (`simple-view-*`), Captain threads switcher and workstreams drawer, Helix app menu > Settings, the `/browse` command for the integrated browser, and the Simple session toolbar expand toggle (`simple-expand-controls-toggle`) for terminal controls. Do not switch to Advanced mode just to reach a sidebar. If (and only if) a specific interaction is genuinely unavailable in Simple mode, set `requiresAdvanced: true` with an `advancedReason`, wrap only those steps with `await driver.withAdvancedMode(async () => { ... })`, and return to Simple mode afterwards unless `returnsToSimple: false` is justified.
3. Register the flow in `scripts/promo-video/live-demo-flows.mjs` with a unique `id`, `slug`, `view`, `scenario`, `description`, `aliases`, `defaultDurationSeconds` (4-12s), `milestones` (optional string array of beat names), and `run`. Add aliases for the view names users are likely to pass through `--views`. The registry validates and normalizes every flow with `defineLiveFlow` and stamps it with `entryMode: "simple"`. For a single run, author the flow in an untracked per-run module passed with `--flows-module` instead of editing the tracked registry; omit `run` to reuse a built-in runner with overridden metadata.
4. If the flow needs seeded data or mock RPCs, add minimal seed data/routes to a scenario in `scripts/qa-mock-server.mjs` (prefer extending `live-overview` for overview flows) and keep scenario `uiSettings.uiMode` at `"simple"` for live scenarios. Do not fake UI state with static images or product-code changes; drive real UI interactions against seeded mock responses.
5. Add focused tests (registry coverage/alias resolution/mode policy in `live-demo-flows.test.mjs`, argument/plan logic and Simple-mode seed script in `capture-live-demo.test.mjs`).
6. Smoke-capture the flow with `node scripts/promo-video/capture-live-demo.mjs --out <tmp> --flow <id> --no-stills` and inspect `capture-manifest.json` (confirm `entryMode: "simple"`, `finalMode`, and milestone timings).

### Rerun capture and render

```bash
# Recapture after changing a flow or mock seed (planner plan path)
node scripts/promo-video/capture-live-demo.mjs \
  --out <run-artifacts>/promo-video/live-clips \
  --plan <run-artifacts>/promo-video/capture-plan.json \
  --theme dark --fps 30
# Or recapture directly from requested views without a plan
node scripts/promo-video/capture-live-demo.mjs \
  --out <run-artifacts>/promo-video/live-clips --views "<views>" --theme dark --fps 30 --pace 0.9

# Re-render a storyboard with live clip enforcement
node scripts/promo-video/render-promo-video.mjs \
  --storyboard <run-artifacts>/promo-video/storyboard.json \
  --out <run-artifacts>/promo-video/<video_filename> \
  --review-dir <run-artifacts>/promo-video/review \
  --music auto --voiceover edge --voice en-US-AndrewNeural --require-clips
```

## Storyboard schema

```json
{
  "title": "Helix Workflows, End to End",
  "closingPhrase": "Come try the workflows now",
  "theme": "dark",
  "intro": { "durationSeconds": 3.5, "narration": "Meet Helix Workflows." },
  "scenes": [
    {
      "id": "chat",
      "view": "Unified Chat & Workspace Sessions",
      "caption": "Send a prompt and watch the assistant reply in the same workspace thread.",
      "narration": "Open a workspace session, send a follow-up prompt, and watch the live reply arrive.",
      "clip": "/abs/path/to/live-clips/chat/live-clip.mp4",
      "trimStartSeconds": 0.9,
      "trimEndSeconds": 7.4,
      "durationSeconds": 6.5,
      "zoom": { "from": 1.0, "to": 1.0, "originX": 0.5, "originY": 0.5 }
    },
    {
      "id": "theme-generator",
      "view": "Theme Generator",
      "caption": "Describe a palette, preview it live, and save a custom theme.",
      "narration": "Type a prompt in the AI Theme Designer, generate a palette with live preview, then save and apply it.",
      "clip": "/abs/path/to/live-clips/theme-generator/live-clip.mp4",
      "trimStartSeconds": 1.1,
      "trimEndSeconds": 9.8,
      "durationSeconds": 8.7,
      "zoom": { "from": 1.0, "to": 1.0, "originX": 0.5, "originY": 0.5 }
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
- `scenes` is 1-20 entries; each needs a non-empty `view`, non-empty `caption`, either a live `clip` (MP4/MOV/M4V/WebM, absolute or relative to the storyboard/repo root) or, for legacy storyboards, an existing PNG/JPEG/WebP `screenshot`, and a `durationSeconds` between 1 and 60.
- The `feature-promo-video` workflow passes `--require-clips` to the renderer: every demo scene must be a `clip` scene, and any `screenshot` scene fails validation. `--require-clips` is optional on the CLI so old screenshot storyboards continue to render locally.
- Live clip scenes accept optional `trimStartSeconds` (default 0) and `trimEndSeconds`; if `trimEndSeconds` is set, `durationSeconds` must fit inside the trim range. The renderer extracts `durationSeconds` of clip frames at the output fps and swaps them inside the scene card. For overview runs, keep demo clips concise (roughly 4-12 seconds).
- Clip metadata: `metadata.json` segments record `clip`, `clipStartSeconds`, and `clipEndSeconds` alongside `screenshot`, and `metadata.json` includes `sceneSummary` (`sceneCount`, `liveClipCount`, `screenshotCount`) so reviewers can verify that every demo scene is a live clip.
- `intro` and `outro` durations are 1-20 seconds (default 3.5 each); total duration is capped at 240 seconds (effective narrated duration is also checked against this cap).
- `zoom.from` / `zoom.to` are clamped to 0.9-1.3; `originX` / `originY` to 0-1.
- snake_case aliases (`closing_phrase`, `duration_seconds`, `screenshot_path`, `label`, `image`, ...) are accepted.
- `narration` (aliases `narrationText`, `narration_text`) is optional on `intro`, each scene, and `outro`; it is required for every timed segment when `--voiceover edge`. Planner guidance for narrated runs: scenes 4-20 seconds, intro/outro 3-15 seconds, total rendered duration within 15% of the requested `duration_seconds` (150-180s for a 165s run), independent caption ≤95 chars, and spoken-friendly wording without ambiguous initialisms.
- Live clip scenes are trimmed with `trimStartSeconds` / `trimEndSeconds` and played at the output fps inside the existing scene card. For live clips, both trim fields are required and must sit inside the manifest `clipDurationSeconds`; `scripts/promo-video/check-storyboard-plan.mjs` enforces this plus the narration word budget and midpoint checks before render.
- Em-dashes (U+2014) are forbidden in storyboard text, narration, captions, titles, closing text, and reports. `scripts/promo-video/promo-text.mjs` sanitizes any stray U+2014 (and U+2013) before rendering or TTS synthesis, and the workflow runs `scripts/promo-video/check-storyboard-text.mjs --storyboard <storyboard.json>` after `write_storyboard` to fail fast listing offending fields.

## Output

The script prints machine-readable lines:

```text
PROMO_VIDEO_RENDERED <abs mp4 path>
PROMO_VIDEO_DURATION_SECONDS <seconds>
PROMO_VIDEO_FRAMES <count>
PROMO_VIDEO_WORKERS <count>                         (parallel renders only; worker progress lines include worker=<n>/<m>)
PROMO_VIDEO_MUSIC_MODE <auto|none|custom>
PROMO_VIDEO_VOICEOVER_MODE edge                    (voiceover=edge only)
PROMO_VIDEO_VOICEOVER_VOICE <voice id>             (voiceover=edge only)
PROMO_VIDEO_AUDIO <codec sampleRateHz channels | none>
PROMO_VIDEO_REVIEW_METADATA <metadata.json path>   (when --review-dir is set)
PROMO_VIDEO_CONTACT_SHEET <contact-sheet.png path> (when --review-dir is set)
PROMO_VIDEO_REVIEW_FRAMES <comma-separated frame paths>
```

With `voiceover none` no narration fields are added to the output or metadata; clip fields and `sceneSummary` are still recorded for live clip scenes.

## Deliverables / review artifacts

- Final MP4 (`<title-slug>.mp4`)
- `review/metadata.json`: render + probe, segments (including `clip` / `clipStartSeconds` / `clipEndSeconds`), `sceneSummary`, music metadata, and optional `voiceover` details
- `review/frames/*.png` + `review/contact-sheet.png`: sampled on the effective timeline (use the capture manifest stills/contact sheets for pre-render clip review)
- `review/narration-cache/*.mp3` + `*.48k.wav` — deterministic narration clip cache (voiceover `edge`, ephemeral OS temp cache when no review dir)
- `iterations/iteration-<N>/metadata.json` + `storyboard.json`: archived previous review iteration metadata and storyboard (never the MP4; created before the next render overwrites `review/`)
- `metadata.json` includes `iteration` and `iterationsArchiveDir` on each review render; stale `review/frames/frame-*.png` files are removed before new frames are written

## Tests

```powershell
pnpm exec vitest run scripts/promo-video/render-promo-video.test.mjs scripts/promo-video/capture-live-demo.test.mjs scripts/promo-video/live-demo-flows.test.mjs scripts/promo-video/generate-promo-narration.test.mjs scripts/promo-video/generate-promo-music.test.mjs scripts/promo-video/promo-text.test.mjs scripts/promo-video/check-storyboard-text.test.mjs scripts/promo-video/check-storyboard-plan.test.mjs
```

Rendered MP4s, WAVs, and review artifacts are outputs; do not commit them. The promo capture and flow tests cover `defineLiveFlow` validation and normalization, registry merge and metadata-only overrides, plan resolution ordering and per-clip scenario/pace/trim overrides, unknown plan flow failures, `--flows-module` loading from temp modules, and `--list-flows --json`.
