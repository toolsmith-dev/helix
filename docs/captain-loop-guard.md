# Captain Loop Guard

Captain's autonomous wakeup loop guard pauses background monitoring when a Captain
session runs too many autonomous wakeups without user input. This prevents runaway
self-triggering loops while keeping unattended pipelines moving.

## Behavior

- **Active work never trips the guard.** Before gating an autonomous wakeup, Helix checks
  `count_active_captain_children` and the pending child-event batch. When child
  workstreams are active or additional wakeup events are buffered, the wakeup is allowed
  and `consecutive_autonomous_wakeups` resets to `0`.
- **Idle runaway protection remains.** When there is no active child work, no pending
  child event, and no user input, each autonomous wakeup increments the counter. Once
  the counter exceeds the configured cap, monitoring pauses (`loop_guard_paused = true`,
  state `awaiting_user`) and a single `loop_guard` alert is posted to the Captain thread.
- **Resume monitoring.** The alert card and Captain status bar expose a **Resume
  monitoring** button when paused. It calls the Captain-scoped RPC
  `resume_captain_monitoring` (`{ sessionId }`), which clears `loop_guard_paused`,
  resets `consecutive_autonomous_wakeups` to `0`, restores `idle` / `waiting_on_children`,
  emits an updated `captain-status` event, and flushes any buffered wakeups immediately.
  Buffered debounce timers and subsequent child events can wake Captain again as soon as
  the guard is cleared.
- Sending a user message also resets the guard, as before.

## Setting

`Settings → Captain → Max consecutive autonomous wakeups` (`maxConsecutiveAutonomousWakeups`
in `UiSettings` / `AppSettings`):

- Default: `10`
- Range: `0–1000` (clamped on the backend and frontend)
- `0` = unlimited (the loop guard never trips)

The setting is persisted in `ui_settings_v1`, loaded into `CaptainManager` on startup
(Tauri desktop and `helix-server`), and applied immediately to the live manager when
saved through `update_ui_settings`. The backend manager setter also clamps to `0..=1000`.

## Built-in child-liveness heartbeat

`captain_schedule_wakeup` supports `wakeOn: "child_state_changed"` without a
`checkCommand`. Helix fingerprints the Captain's child sessions locally on each
`intervalSeconds` tick (0 LLM tokens when unchanged) and only claims a wake when the
fingerprint delta, a stale running child past `staleAfterSeconds`, or an error/failed
completion is detected. The last-seen snapshot and per-condition cooldown are persisted
on the wakeup row, so unchanged or suppressed checks reschedule silently and never enter
`spawn_wakeup_flush`, never increment `fire_count`, and never touch
`consecutive_autonomous_wakeups`. Claimed heartbeat wakes while child work is active
follow the work-aware exemption above; idle heartbeat wakes (delta, completion, stale, or
error with no active children) still count against the cap. Unchanged or suppressed
heartbeat checks are silent and never count. Heartbeat wakeups are guard-protected: if
the guard is already paused, the due row is left untouched and claimed after resume; if a
claimed heartbeat wake trips the guard, its event is requeued instead of dropped so it is
delivered when monitoring resumes. Non-heartbeat events while paused remain dropped.

## Backend API

- `CaptainManager::set_max_consecutive_autonomous_wakeups(cap)` — clamps `0..=1000`; `0` is unlimited.
- `CaptainManager::try_begin_autonomous_wakeup(session_id, active_child_work)` — accounts for
  pending wakeup events internally and resets the counter while work is active.
- `service::resume_captain_monitoring(sink, db, acp_manager, session_id)` — RPC exposed as
  `resume_captain_monitoring` on Tauri and `helix-server`.
