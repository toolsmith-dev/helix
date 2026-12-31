# Quality Pipeline: Feature Development & Release QA Workflows

This repo now has four git-tracked `helix.workflow/v1` pipelines under `.helix/workflows/`:

| Workflow | File | Category | Purpose |
| --- | --- | --- | --- |
| `feature-development` | `.helix/workflows/feature-development.yaml` | `shipping` | Per-feature path: spec -> human spec gate -> implementation worktrees -> deterministic checks -> bounded review-fix loop -> final human gate -> PR or handoff. |
| `release-qa` | `.helix/workflows/release-qa.yaml` | `release` | Pre-release gate: git-clean preflight -> full deterministic gates -> independent QA/dogfood audit -> bounded QA-fix loop -> human release approval -> handoff. |
| `ux-world-class-iteration` | `.helix/workflows/ux-world-class-iteration.yaml` | `review` | Iterative UX polish: build and run the app in QA mode -> exercise each requested view and capture screenshots of every state -> describe what each view does -> review the UX -> apply improvements and recapture every state -> repeat until the UX is looking good. |
| `feature-promo-video` | `.helix/workflows/feature-promo-video.yaml` | `media` | Promo video generator: capture screenshots of the requested views/features -> review the images and write the transcript/storyline, shot list, storyboard, and music direction -> deterministic Chrome + ffmpeg render (intro logo + title, demo scenes, outro logo + closing phrase; optional Edge TTS voiceover narration with timeline fitting and music ducking) -> bounded review / fix loop until the video is looking good -> report. |

All four workflows are declarative Stage-DAGs executed by the Helix workflow runtime. They are repo-scoped, portable, and contain no local UUID pins or `team.preset` entries.

## Root-Cause Analysis: Why Earlier QA Missed Issues

The previous process tested implementation boundaries and trusted them as release evidence. That left gaps that the two workflows now close explicitly:

1. **Boundary-only tests** — Unit tests mocked RPC handlers, stores, and components, so wiring mistakes between real layers (DAG compiler -> persisted tasks -> runtime -> gate resolution -> resumption) passed unit tests but failed in real runs.
2. **No real backend + UI journeys** — Nothing drove the built frontend against the seeded mock server or `helix-server`, so Workflow Library rendering, launch prefill, human gate cards, approve/rework, workflow completion, and side-effect cleanup were never observed end to end.
3. **Schema/runtime mismatches** — Workflows could parse and statically validate while failing at compile or execution: unresolved agent/model bindings, missing upstream `routeTo` targets, invalid template references, optional outputs on skipped steps, and dropped `configOptions`.
4. **No real-run visual matrix** — Dark/light themes, narrow viewports, modal layering, overflow, and contrast were not inspected via screenshots on real seeded states.
5. **Ad hoc release gates** — Release verification depended on whoever ran a subset of commands manually, with inconsistent commands and no durable approval record.
6. **Cleanup and side-effect drift** — Temporary screenshot directories, scratch databases, and untracked files could survive checks; no preflight enforced a clean worktree.
7. **AI-generated workflow validation errors** — Generated YAML often passed syntax checks but failed runtime binding/schema rules, and the failures surfaced only when a run was launched.
8. **Worktree dependency bootstrap** — Integration worktrees created per run do not inherit `node_modules`, and `scripts/ensure-node-modules.mjs` returns early when `node_modules` is absent, so plain `pnpm exec` does not self-heal. On the first real `release-qa` run, `pnpm exec tsc --noEmit` failed inside the run integration worktree with `'"tsc"' is not recognized...` / `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "tsc" not found`. Deterministic gates must therefore bootstrap dependencies explicitly with `pnpm install --frozen-lockfile` before any `pnpm` check.

## The New Process

### `feature-development.yaml`

1. **Intake & Spec (`draft_spec`, role `architect`)** writes `${{ run.artifactsDir }}/spec.md`, target file lists, risk level, the concrete regression/e2e test plan, and visual QA plan.
2. **Human Spec Gate (`approve_spec`)** — durable gate with `previewArtifacts` = `spec.md`; actions `approve` / `rework` (routes back to `draft_spec`) / `reject`; 48h timeout.
3. **Implementation in worktrees** — guarded parallel steps `impl_backend` (role `backend_engineer`, `when: inputs.include_backend`) and `impl_frontend` (role `frontend_engineer`, `when: inputs.include_ui`), both `useWorktree: true`. Frontend work includes 5-locale parity and dark+light screenshot capture into the run artifacts directory; backend work requires Rust integration tests registered in `tests/integration/main.rs`.
4. **Deterministic Verification** — `check_node_deps` runs first (`pnpm install --frozen-lockfile`, fails closed) to bootstrap `node_modules` in the run integration worktree, then checks run with `onFail.routeTo` back to the owning implementation step and `maxIterations: 3`:
   - `pnpm install --frozen-lockfile` (Node dependency bootstrap)
   - `cargo nextest run -p helix-core -p helix-server` (independent of Node deps)
   - `pnpm exec tsc --noEmit` (depends on `check_node_deps`)
   - `pnpm test` (depends on typecheck)
   - `pnpm run build` (depends on tests)
   Every command is derived from existing repo scripts/tooling.
5. **Bounded Review-Fix Loop (`review_fix`)** — evaluator (`reviewer`) + optimizer (`implementer`, worktree) + `postFixCheck: pnpm run build`; `maxIterations: 3`; `onExhausted: human_gate`.
6. **Final Human Gate (`approve_delivery`)** — previews the spec and optional screenshots; approve / rework (routes back to `draft_spec`) / reject; 48h timeout.
7. **Ship / Handoff (`open_pr`, role `release_engineer`)** — controlled by the `open_pr` boolean input (default `true`). When true it verifies clean git state, writes the PR body, pushes the integration branch, and opens a PR with `gh pr create --body-file` including `Closes <issue>. When false it writes only `${{ run.artifactsDir }}/handoff.md`. It never auto-merges.

### `release-qa.yaml`

1. **Git-Clean Preflight** — `check_repo_root` first verifies the run is inside a git worktree (`git rev-parse --is-inside-work-tree`, `exit_0`, fail closed); `check_git_clean` (depends on `check_repo_root`) requires `git status --porcelain --untracked-files=all` to produce no output (`output_matches: "^$"`) and `check_diff_hygiene` (depends on `check_repo_root`) requires `git diff --check` to exit 0; failures fail the run before expensive gates.
2. **Full Deterministic Gates** — `check_node_deps` first bootstraps `node_modules` in the run integration worktree with `pnpm install --frozen-lockfile` (plain `pnpm exec` fails without it), then frontend typecheck (depends on `check_node_deps`), frontend tests, frontend build, and Rust core/server tests (`cargo nextest run -p helix-core -p helix-server`), all required and failing closed.
3. **Independent QA / Dogfood Audit (`qa_dogfood`, role `qa_engineer`)** — exercises build + seeded mock UI (`scripts/qa-mock-server.mjs` / `pnpm run qa:serve`), real backend (`helix-server`), dark/light screenshots (`pnpm run qa:screenshot -- --theme both`), error/edge paths, and cleanup. It writes `${{ run.artifactsDir }}/qa-evidence.md` and returns structured `report_path`, `verdict`, `findings`, and `evidence_paths`.
4. **Bounded QA-Fix Loop (`qa_fix_loop`)** — evaluator (`reviewer`) verifies findings against the integrated diff and re-runs affected gates; optimizer (`implementer`, worktree) fixes root causes; `postFixCheck: pnpm run build`; `maxIterations: 3`; `onExhausted: human_gate`.
5. **Final Human Release Gate (`approve_release`)** — previews the QA report/evidence artifacts; approve / rework (routes back to `qa_dogfood`) / reject; 48h timeout.
6. **Post-Gate Handoff (`release_handoff`, role `release_engineer`)** — runs only after approval, writes `${{ run.artifactsDir }}/release-handoff.md`, and makes no tag/push/publish/merge side effects. This is what transitions an approved run to `completed`.

### `ux-world-class-iteration.yaml`

`ux-world-class-iteration` exercises the app in QA mode, describes what each view does, and iterates visually on the UX of the named sections until Hydrogen approves:

1. **Build** — `check_repo_root` verifies the run is inside a git worktree (`git rev-parse --is-inside-work-tree`, `exit_0`, fail closed); `check_node_deps` (depends on `check_repo_root`) runs `pnpm install --frozen-lockfile`, then `check_build` (depends on `check_node_deps`) runs `pnpm run build`; all are required `exit_0` gates that fail closed.
2. **Capture Baseline Screenshots (`capture_baseline`, role `ux_engineer`, OMP, no worktree)** — starts the seeded QA backend (`node scripts/qa-mock-server.mjs --port 0`), navigates to every section in the `sections` input, exercises all functionality there (menus, pickers, tabs, dialogs, filters, primary/secondary actions, empty/loading/error states), captures every state for the selected theme(s) (`themes` input; `dark` by default, `light` for light only, `both` for dark + light) under `${{ run.artifactsDir }}/ux-screenshots/baseline/`, and writes `manifest.json` recording the captured theme(s), views, states, and screenshot files. Returns `screenshot_dir`, `manifest_path`, and `screenshot_files`.
3. **Describe Views (`describe_views`, role `ux_describer` = OMP + `homelab/auto`, no worktree)** — reads the manifest and the captured screenshots for the selected theme(s) and writes `${{ run.artifactsDir }}/ux-view-descriptions.md` describing what each view and state does, returning `descriptions_path` and `summary`.
4. **Bounded Review-Fix Loop (`ux_review_loop`)** — `maxIterations: 6`, `onExhausted: human_gate`, `passWhen` on `${{ loop.lastEvaluatorOutputs.verdict == 'looking good' }}`. The evaluator (role `ux_reviewer` = GitHub Copilot CLI + `gemini-4-hydrogen`, no worktree) reads the descriptions and newest screenshots for the selected theme(s) only and returns `feedback`, `improvements`, and `verdict` (`looking good` | `needs work`); the optimizer (role `ux_engineer`, worktree) applies the improvements following AGENTS.md design rules, rebuilds, re-exercises the views, and recaptures every state in the same selected theme(s) into `${{ run.artifactsDir }}/ux-screenshots/after-iteration-<N>/` with its own `manifest.json`; `postFixCheck` runs `pnpm run build`.
5. **Report (`ux_report`, role `ux_engineer`, OMP, no worktree)** — writes `${{ run.artifactsDir }}/ux-review-report.md` with the reviewed theme(s), per-view verdicts, changes per iteration, final screenshot paths for the captured theme(s), and remaining polish ideas.

The `sections` input is primary and required. The `themes` input is an optional enum (`dark` | `light` | `both`) that defaults to `dark`; blank means dark only. Role/config defaults: `ux_describer` = OMP + `homelab/auto`, `ux_reviewer` = GitHub Copilot CLI + `gemini-4-hydrogen`, and the capture/optimizer/report agents default to OMP + `homelab/auto` with `ux_engineer` `thinking: auto`; `bindingPolicy: fallback` lets session/project defaults apply when a configured layer does not resolve.

### `feature-promo-video.yaml`

**No em-dash rule:** promo video content must never contain em-dash characters (U+2014); rewrite with commas, colons, periods, or plain hyphens. The `write_storyboard`, optimizer, and `promo_report` prompts state this hard rule, and the report prompt applies it to `promo-report.md`. After `write_storyboard` (before `render_promo_video`) the deterministic `check_storyboard_text` check step runs `node scripts/promo-video/check-storyboard-text.mjs --storyboard "${{ steps.write_storyboard.outputs.storyboard_path }}"`, exits non-zero with the list of offending JSON fields when any U+2014 remains (fail closed), and `render_promo_video` depends on it. As a second line of defense, `scripts/promo-video/promo-text.mjs` is the shared sanitizer used by both the renderer and the narration generator: titles, closing text, scene views, captions, and narration are normalized (U+2014 becomes a spaced plain hyphen, U+2013 becomes a plain hyphen) before TTS synthesis, rendering, or review metadata so a stray em-dash cannot reach audio or pixels.

`feature-promo-video` turns captured screenshots of selected app views/features into a structured promo video (intro -> demo -> outro) and polishes it in a bounded review loop:

1. **Prepare** — `check_repo_root` verifies the run is inside a git worktree (`git rev-parse --is-inside-work-tree`, `exit_0`, fail closed); `check_ffmpeg` (depends on `check_repo_root`) verifies the local `ffmpeg`/`ffprobe` toolchain (`ffmpeg -version`, `exit_0`, fail closed); `check_narration_tools` (depends on `check_repo_root`, `when: "${{ inputs.voiceover == 'edge' }}"`, `exit_0`, fail closed) runs `node scripts/promo-video/generate-promo-narration.mjs --check` to verify Python + `edge_tts` before any TTS work (skipped for `voiceover: none`); `check_node_deps` (depends on `check_repo_root`) bootstraps `node_modules` (`pnpm install --frozen-lockfile`); `check_build` (depends on `check_node_deps`) runs `pnpm run build` for the seeded QA app.
2. **Capture Showcase Screenshots (`capture_screenshots`, role `video_engineer`, OMP, no worktree)** — starts `scripts/qa-mock-server.mjs --port 0`, drives headless Chrome/Edge over CDP (same zero-dependency pattern as `scripts/qa-screenshot.mjs`), exercises every view in the `views` input, and captures clean 1440x900 PNGs for the selected `theme` (`dark` default or `light`) into `${{ run.artifactsDir }}/promo-screenshots/` with a `manifest.json` mapping views and states to screenshots. Returns `screenshot_dir`, `manifest_path`, and `screenshots`.
3. **Storyboard (`write_storyboard`, role `video_planner` = GitHub Copilot CLI + `gemini-4-neon`, no worktree)** — inspects every captured screenshot and writes `${{ run.artifactsDir }}/promo-video/story-script.md` (transcript/storyline, shot list, music direction) and `${{ run.artifactsDir }}/promo-video/storyboard.json` (title, closing phrase, theme, intro/outro durations, demo scenes with screenshot/caption/zoom/duration, music direction, plus optional `narration` on intro/scenes/outro). For `voiceover: edge`, the planner emits an independent short on-screen `caption` (≤95 chars) and spoken `narration` for `intro`, every scene, and `outro`, sizes narrated scenes to 4-20s and intro/outro to 3-15s, keeps the total within 15% of `duration_seconds` (for the 165s narrated run: 150-180s), and writes spoken-friendly wording without ambiguous initialisms like "DAG" or "OMP" (the renderer fits the final timeline to actual TTS durations). Also returns `video_filename`: a deterministic title-derived MP4 filename (kebab-case slug of `title`, lowercase, accent-stripped, non-alphanumeric runs collapsed to `-`, trimmed, capped at 60 chars on a `-` boundary, `.mp4` appended, no path separators, falling back to `helix-promo-video.mp4` when empty). Example: title `Helix Workflows — Visual DAGs, Portable YAML, Bounded Loops` -> `helix-workflows-visual-dags-portable-yaml-bounded-loops.mp4`. Returns `storyboard_path`, `script_path`, `video_filename`, `music_direction`, and `summary`.
4. **Render (`render_promo_video`, check step)** — runs `node scripts/promo-video/render-promo-video.mjs --storyboard ... --out ${{ run.artifactsDir }}/promo-video/${{ steps.write_storyboard.outputs.video_filename }} --review-dir ${{ run.artifactsDir }}/promo-video/review --music "${{ inputs.music }}" --voiceover "${{ inputs.voiceover }}" --voice "${{ inputs.narration_voice }}"`. The output filename is `<video_filename>` (the title-derived slug from `write_storyboard`), e.g. `helix-workflows-visual-dags-portable-yaml-bounded-loops.mp4` for the example above; the video, `review/metadata.json`, `review/frames/*.png`, and labeled `review/contact-sheet.png` are all produced by this one render invocation. The renderer is zero-dependency: it renders a deterministic timeline in headless Chrome/Edge via CDP (intro: centered Helix logo + title; demo: framed screenshots with Ken Burns zoom + caption pills; outro: centered Helix logo + closing phrase), pipes JPEG frames to `ffmpeg` (H.264 `yuv420p`, `+faststart`). With `voiceover: edge`, it requires `narration` on intro/scenes/outro, synthesizes Edge TTS clips via `scripts/promo-video/generate-promo-narration.mjs` (cached by voice+rate+text in `review/narration-cache/`, reused across review iterations and retries; transient failures — non-zero exit, missing output, or empty output — retry with exponential backoff from 1.5s up to 8s, default 4 retries via `--narration-retries` = 5 attempts), sets effective duration = `max(authored, 0.25s lead-in + tts + 0.35s tail)`, rebuilds the timeline/review frames (rejecting effective totals over 240s), and muxes video + music + narration as separate ffmpeg inputs with `sidechaincompress` music ducking, `amix`, and `loudnorm` (`I=-16`, `TP=-1.5`); `music: none` becomes voice-only. With `voiceover: none` (default) the render, stdout, and metadata are byte-for-byte unchanged. The command fails the run if the storyboard is invalid, narration is missing for `edge`, Chrome/ffmpeg/Python edge-tts is missing, or encoding fails.
5. **Bounded Review-Polish Loop (`video_review_loop`)** — `maxIterations: 5`, `onExhausted: human_gate`, `passWhen` on `${{ loop.lastEvaluatorOutputs.verdict == 'looking good' }}`. The evaluator (role `video_reviewer` = GitHub Copilot CLI + `gemini-4-hydrogen`, no worktree) reads `metadata.json`, the storyboard, and `story-script.md`, visually inspects the contact sheet and every extracted frame (extracting extra ffmpeg frames when needed), and returns `feedback`, `improvements`, and `verdict` (`looking good` | `needs work`). With `voiceover: edge`, it checks narration coverage (intro + every scene + outro), segment timings/authored-vs-effective durations, truncation flags, the requested duration window, audio stream/loudness presence, caption/frame quality, and requested-beat coverage from the `voiceover` metadata block. The optimizer (role `video_engineer`, OMP, worktree) applies the improvements to the storyboard and/or `scripts/promo-video/` renderer (including narration text, captions, scene order/durations, zoom, layout, and audio behavior), re-renders the canonical video/review artifacts with the same `--voiceover`/`--voice` flags, and archives each iteration to `${{ run.artifactsDir }}/promo-video/iterations/iteration-<N>/`; `postFixCheck` re-runs the deterministic renderer with the same flags (`exit_0`, 1200s) so the canonical output is always reproducible from the storyboard.
6. **Report (`promo_report`, role `video_engineer`, OMP, no worktree)** — writes `${{ run.artifactsDir }}/promo-video/promo-report.md` with the final verdict, iterations used, video summary, storyline/shot list, music direction and how the audio was produced, narration mode/voice + transcript + per-segment timings + audio metadata when `voiceover: edge`, toolchain assumptions, artifact paths, and remaining polish ideas.

Inputs: `views` (primary, required — comma-separated views/features to showcase), `title` (required), `closing_phrase` (default `Come try the workflows now`), `duration_seconds` (number, default `24`), `theme` (enum `dark` default | `light`), `music` (`auto` default | `none` | path to a local audio file), `voiceover` (enum `none` default | `edge`), and `narration_voice` (string, default `en-US-AndrewNeural`). Role/config defaults: `video_planner` = GitHub Copilot CLI + `gemini-4-neon`, `video_reviewer` = GitHub Copilot CLI + `gemini-4-hydrogen`, and capture/optimizer/report agents use OMP + `homelab/auto` with `video_engineer` `thinking: auto`; `bindingPolicy: fallback` applies.

**Music and video toolchain assumptions:** there is no AI music generator in the repo, so Neon produces the music direction (style, mood, tempo, energy arc, instruments) and the renderer produces audio deterministically. With `music: auto`, `scripts/promo-video/generate-promo-music.mjs` synthesizes a royalty-free tech-forward promo soundtrack stereo WAV (118 BPM 4/4 melodic synthwave groove driven by the storyboard `music` direction — rising pad/arp intro with a soft downbeat hit at the intro/demo cut, continuous 16th arp + soft kick/clap/hats + sub/mid bass + Rhodes e-piano stabs + airy pad + 8-bar lead hook with echo, subtle lift in the final ~20s, 1-bar fills every 8 bars, and a warm Cmaj9 -> Cmaj7 pad/e-piano resolve with cosine fade-out) and muxes it as AAC 192 kbps. The music stays swap-able via `--music <path>`. A custom `music` path is looped/faded and muxed; `none` renders silent. **Optional voiceover:** with `voiceover: edge`, `scripts/promo-video/generate-promo-narration.mjs` synthesizes Edge TTS narration for intro/scenes/outro (resolving `python` then `python3`, importing `edge_tts`, retrying transient failures once, converting clips to 48 kHz stereo, probing exact durations with ffprobe, caching clips by hash of voice+rate+text in `review/narration-cache/`), fits effective segment durations to `max(authored, 0.25s + tts + 0.35s)`, and writes a timeline-aligned narration WAV. The renderer muxes video + music + narration separately, attenuates music and ducks it under speech with `sidechaincompress` (restoring level in pauses), mixes with `amix`, and applies final `loudnorm` (`I=-16 LUFS`, `TP=-1.5 dBFS`); `music: none` yields voice-only. `voiceover: none` is the unchanged legacy pipeline. Requirements: Node.js 22+, `ffmpeg`/`ffprobe` in PATH, Chrome/Edge installed (auto-discovered via CDP), and for `voiceover: edge` Python with the `edge-tts` package (`python -m pip install edge-tts`). Rendered MP4s/WAVs/review artifacts stay in the run artifacts directory and are not committed.

## Repository Workflow Launch Guard

Repo-scoped workflows (`repo:<slug>` from `<project>/.helix/workflows/`) require a concrete repository binding. Launch and dry-run preview refuse repo-scoped runs when the resolved working directory would fall back to the process cwd (`"."`) or to a non-git directory with no project binding, returning `REPO_WORKFLOW_UNBOUND` with: `Repository workflow '<slug>' requires a project or git worktree; bind a project before launching (refusing to run in <dir>)`. At runtime, `resolve_run_working_dir` returns the same error for repo-scoped runs with no binding instead of `"."`, so check steps fail with the real cause. Workspace-scoped workflows keep the legacy `"."` fallback and still run outside git.

## Configuring Your Agent and Model

All four YAML files start with a clearly marked `Configure your agent/model here` block. Repo defaults target this workstation's stack:

- `bindingPolicy: fallback`
- `team.defaultAgentKind: omp` (Oh My Pi)
- `team.defaultModel: homelab/auto`
- role-level `configOptions: { thinking: auto }`

To use another stack:

1. Change `team.defaultAgentKind` and `team.defaultModel` in the block. The value is a logical `agentKind` (for example `claude-code`, `codex`, `gemini-cli`, `omp`) plus a model value/display name/unique prefix from that agent's catalog.
2. Update or remove the role-level `thinking` config option if your agent uses a different config key/value or has no thinking option. Role bindings can also declare `agentKind`/`model` locally if different roles need different agents.
3. Keep `bindingPolicy: fallback`: if the configured agent or model is unavailable on the executing machine, that layer is skipped and session/project defaults apply. Skipped layers are recorded in the binding report, run notes, and launch preflight warnings; nothing is silently substituted. If you need fail-fast behavior on a controlled machine, you can override the policy at launch.

Do not add `team.preset` or UUID `agentConnectionId`/`targetNodeId` values to these shared repo workflows — repo-scope validation flags those as non-portable warnings.

## Running Locally

### Run the workflows

- **From the app**: open **Workflow Library**, pick **Helix Feature Development Pipeline** (`feature-development`) or **Helix Release QA Gate** (`release-qa`) from the repo source, fill inputs, launch, and resolve human gates from the approval card/Inbox.
- **Inputs**:
  - `feature-development`: `issue`, `goal` (primary), optional `target_branch` (default `main`), `include_backend`, `include_ui`, `open_pr` (default `true`).
  - `release-qa`: `release_version` (primary), optional `release_notes`.
  - `ux-world-class-iteration`: `sections` (primary), optional `themes` (`dark` default | `light` | `both`); leave blank for dark only.
  - `feature-promo-video`: `views` (primary), `title`, optional `closing_phrase` (default `Come try the workflows now`), `duration_seconds` (default `24`), `theme` (`dark` default | `light`), `music` (`auto` default | `none` | local track path), `voiceover` (`none` default | `edge`), `narration_voice` (default `en-US-AndrewNeural`).

### Run the tests

Targeted Rust tests for the repo workflow pipelines (static validation, discovery, compile, fallback, and the repo-scoped runtime gate/handoff regression test):

```powershell
cargo nextest run -p helix-core --test integration workflows_repo_pipelines_tests
cargo nextest run -p helix-core --test integration workflows_quality_pipeline_e2e_tests
# Without cargo-nextest:
cargo test -p helix-core --test integration workflows_repo_pipelines_tests
cargo test -p helix-core --test integration workflows_quality_pipeline_e2e_tests
```

The deterministic gates the workflows themselves run (an integration worktree without `node_modules` must run the install step first):

```powershell
pnpm install --frozen-lockfile
pnpm exec tsc --noEmit
pnpm test
pnpm run build
cargo nextest run -p helix-core -p helix-server
```

Manual QA helpers used by `release-qa`:

```powershell
pnpm run qa:serve -- --port 0
pnpm run qa:screenshot -- --out <temp-dir> --theme both
```

Promo video renderer used by `feature-promo-video` (see `scripts/promo-video/README.md`):

```powershell
node scripts/promo-video/render-promo-video.mjs --storyboard <storyboard.json> --out <out-dir>/<video_filename> --review-dir <review-dir> --music auto --voiceover none --voice en-US-AndrewNeural
# Voiceover variant (requires narration on intro/scenes/outro; Python + edge-tts):
node scripts/promo-video/render-promo-video.mjs --storyboard <storyboard.json> --out <out-dir>/<video_filename> --review-dir <review-dir> --music auto --voiceover edge --voice en-US-AndrewNeural --narration-retries 4
# Preflight + standalone narration WAV (effective timeline):
node scripts/promo-video/generate-promo-narration.mjs --check
node scripts/promo-video/generate-promo-narration.mjs --storyboard <storyboard.json> --out narration.wav --voice en-US-AndrewNeural
# Example: --out out/helix-workflows-visual-dags-portable-yaml-bounded-loops.mp4
# Omitting --out derives <video_filename> from storyboard.title: <storyboard dir>/<title-slug>.mp4
# Standalone soundtrack WAV (same generator/music direction the auto mode uses):
node scripts/promo-video/generate-promo-music.mjs --duration 85.5 --intro 3.5 --outro-start 81.5 --tempo 118 --out promo-music.wav
pnpm exec vitest run scripts/promo-video/generate-promo-music.test.mjs scripts/promo-video/render-promo-video.test.mjs scripts/promo-video/generate-promo-narration.test.mjs
```

## Regression Coverage Added by the Workflows

`crates/helix-core/tests/integration/workflows_repo_pipelines_tests.rs` asserts both new workflows are discovered, validate with zero static diagnostics, compile with sample inputs, expose the expected gates/steps/loop/config defaults, include the `check_repo_root` checkout preflight (`git rev-parse --is-inside-work-tree`, `exit_0`, fail action) as the first step of the first stage with the other first-stage checks depending on it, include the `check_node_deps` bootstrap step (`pnpm install --frozen-lockfile`, `exit_0`, fail action) with `check_frontend_typecheck` depending on it, have upstream-only `routeTo` targets, and still compile through session/project defaults when OMP is absent (fallback). It also asserts `ux-world-class-iteration` parses and validates with zero diagnostics and wires the `sections` input, the optional `themes` enum input (default `dark`, values `dark` | `light` | `both`, resolved to `dark` when omitted), build gates, baseline capture with its theme-aware state manifest, the OMP `describe_views` step, and the Copilot-Hydrogen / OMP review loop whose prompts reference `${{ inputs.themes }}` instead of hardcoding dark and light in stage order.

`crates/helix-core/tests/integration/workflows_repo_cwd_guard_tests.rs` covers the repo-scoped launch guard and cwd resolution: project-less sessions without a worktree are rejected with `REPO_WORKFLOW_UNBOUND`, preview surfaces the same error, non-git worktree paths without a project binding are refused, repo runs with a project or git worktree still resolve and run a check-only workflow to completion, workspace-scoped workflows outside git keep the `"."` fallback, and unbound repo-scoped runs error from `resolve_run_working_dir` instead of returning `"."`.

`crates/helix-core/tests/integration/workflows_quality_pipeline_e2e_tests.rs` closes the schema/runtime gap without an LLM:

- Seeds an `omp` agent + persisted model catalog and validates both repo workflows through repo-scope DB-aware validation (zero errors/warnings), `preview_workflow_run`, and full compile/persist. It verifies resolved OMP connection, canonical `homelab/auto`, merged `thinking: auto` config options, compiled DAG dependencies, gate previews/actions, and loop evaluator/optimizer/post-fix structure.
- Discovers a repo-scoped check-only workflow from a temp `.helix/workflows/` directory, compiles it through the real workflow compiler, executes the real Teamwork DAG, pauses on a human gate with a resolved preview artifact, approves via `resolve_workflow_gate`, and waits for the post-gate handoff step to complete with interpolated gate outputs. This catches regressions in discovery -> compile -> runtime -> gate -> resume -> completion that boundary unit tests miss.

`crates/helix-core/tests/integration/workflows_repo_pipelines_tests.rs` also validates `feature-promo-video`: the `views` (primary/required text), `title` (required), `closing_phrase` (default `Come try the workflows now`), `duration_seconds` (default `24`), `theme` (enum `dark` default | `light`), `music` (default `auto`), `voiceover` (enum `none` default | `edge`), and `narration_voice` (default `en-US-AndrewNeural`) inputs; the `video_planner` (GitHub Copilot CLI + `gemini-4-neon`), `video_reviewer` (GitHub Copilot CLI + `gemini-4-hydrogen`), and `video_engineer` (`thinking: auto`) roles; the `check_ffmpeg` / conditionally-gated `check_narration_tools` (`when` on `voiceover == edge`, `generate-promo-narration.mjs --check`, fail closed) / `check_node_deps` / `check_build` gates; the capture -> storyboard -> render -> bounded loop -> report stage order; the `write_storyboard` `video_filename` string output (required), title-slug prompt rules, and narration-aware storyboard rules; the `scripts/promo-video/render-promo-video.mjs` render, optimizer re-render, and post-fix commands all writing `${{ run.artifactsDir }}/promo-video/${{ steps.write_storyboard.outputs.video_filename }}` with `--voiceover`/`--voice` flags (no hard-coded `promo-video/promo.mp4` anywhere in the workflow); narration-aware evaluator/optimizer/report prompts; and the loop's `maxIterations: 5`, `passWhen` verdict guard, evaluator/optimizer roles and outputs.
