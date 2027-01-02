# t3code Watch Specs — 2027-01-02

Source: merged `pingdotgg/t3code` PRs from the 2027-01-02 daily watch. Four Helix
features selected for later implementation (Helix issue/PR links intentionally
not created yet).

| # | Feature | t3code ref | Effort | Priority |
|---|---------|-----------|--------|----------|
| 1 | ACP subagent own model + close `waiting` on idle | [#71195](https://github.com/pingdotgg/t3code/pull/71195) | S–M | High (visible stuck state, small fix) |
| 2 | Next-prompt suggestions (incl. Captain framing) | [#71353](https://github.com/pingdotgg/t3code/pull/71353) | M–L | Medium |
| 3 | Find in Thread | [#71197](https://github.com/pingdotgg/t3code/pull/71197) | S–M | Medium |
| 4 | PR checks: cancelled vs failed | [#71279](https://github.com/pingdotgg/t3code/pull/71279) (+ [#71303](https://github.com/pingdotgg/t3code/pull/71303)) | S | High (small, removes misleading data) |

Suggested order: **4 → 1 → 3 → 2**.

## Repo rules that apply to every item

- Rust tests live in separate files under `<crate>/tests/integration/` and must be
  registered (`mod <name>;`) in that crate's `tests/integration/main.rs`. No inline
  `#[cfg(test)] mod tests` blocks in source files.
- Frontend changes need Vitest tests beside the component (`*.test.tsx`).
- Any new `AppSettings` field in `src/settings.ts` **must** be mirrored in
  `UiSettings` in `crates/helix-core/src/ui_preferences.rs` (camelCase serde) or
  `update_ui_settings` / `ui-preferences-updated` strips/reverts it.
- New user-facing strings go into all locale folders (`en`, `de`, `es`, `fr`, `zh-CN`).
- New UI uses semantic theme tokens (`card`, `background`, `muted`, `primary`, `border`,
  `success`, `warning`, `info`, `danger`, etc.) and shared `src/components/ui/*`
  primitives; no native `<select>` and no hardcoded palette/hex colors.
- No backend change is needed for Document 3 (Find in Thread) unless message paging is
  added later.

---

## 1. ACP subagent: show own model + close `waiting` on turn end

**t3code reference:** https://github.com/pingdotgg/t3code/pull/71195

### Goal

1. When an ACP subagent reports its own model via `config_option_update` on its child
   session, the subagent card shows that model. It takes precedence over any model
   inferred from the launch tool call.
2. When the parent turn ends, a subagent still in `waiting` state closes with the turn
   (`completed`, or `failed` if the turn failed) instead of staying stuck on the waiting
   clock/indicator.

### Current gaps in Helix

- `PersistedSubagent` (`crates/helix-core/src/service.rs`) has no `model` field.
  `SessionUpdate::SubagentUpdate` (`crates/helix-core/src/acp/protocol.rs`) has no model
  either.
- Frontend `AcpSubagentState` (`src/types.ts`) has no `model`. `extractSubagentRuns`
  (`src/components/SubagentPanel.tsx`) only derives `model` by parsing tool-call args
  (Copilot / Claude / OMP style). `SubagentPanel` already renders `activeRun.model` as a
  chip when present.
- In `service.rs`, the child-session branch of the prompt streaming callback
  (`is_child_session` / `prompt_blocks_streaming_with_envelope_handlers`) only handles
  `SubagentUpdate`, `SessionMessage`, `TextDelta`, and `ToolCall`. Child-session
  `SessionUpdate::ConfigOptions` falls into `_ => {}` and is dropped.
- `normalize_subagent_status` maps `"waiting"` to status `"waiting"`, and
  `SubagentPanel` renders it with the waiting (Clock) state.
  `finalize_turn_subagents` only finalizes statuses matching
  `is_non_terminal_tool_or_subagent_status` (`"" | "pending" | "in_progress" |
  "running"`), so `"waiting"` survives turn end. The `state: Some(None)` clearing branch in
  `apply_subagent_update` also skips `"waiting"`.
- Subagent snapshots are persisted as JSON in `messages` rows with role `"subagent"`
  (`persist_turn_subagents_with_visibility`) and streamed live via
  `PromptUpdate::SubagentUpdate` (`prompt-update` event, payload `type:
  "subagentUpdate"`). The frontend parses them as `AcpSubagentState`.

### Behavior contract

1. Child-session `config_option_update` whose `configOptions` includes a model option
   (detected with `service::is_model_config_option`) and a non-empty `currentValue`:
   - Find or create the subagent entry keyed by the child envelope `sessionId`, using the
     same parent fallback as the existing child `SubagentUpdate` branch
     (`parent_session_id.or_else(|| Some(child_sid.to_string()))`).
   - Set `entry.model = Some(trimmed current value)`.
   - Emit `PromptUpdate::SubagentUpdate { subagent }` on `prompt-update` so the live card
     updates immediately.
   - A nested subagent's update only changes that nested entry; it never overwrites its
     parent's card.
   - An update without a model option, or with an empty model value, is ignored and does
     not clear an existing model.
2. Model precedence: if a run has both a tool-call-derived model and an ACP `sub.model`,
   `sub.model` wins.
3. Turn finalization: `finalize_turn_subagents` also finalizes entries whose status is
   `"waiting"` (case-insensitive):
   - `terminal_status == "completed"` → `"completed"`, no error.
   - `"failed"` → `"failed"`, and set `entry.error` from `error_msg` if `entry.error` is
     `None`.
   - `"cancelled"` → `"cancelled"`.
   - Existing callers already emit final `SubagentUpdate` events and persist the
     subagent JSON rows.
4. Clearing state (`subagent_update` with `state: null`, i.e. `apply_subagent_update`
   `Some(None)`) also promotes `"waiting"` entries to `"completed"` alongside
   running/pending/in_progress.
5. Do **not** add `"waiting"` to `is_non_terminal_tool_or_subagent_status` /
   `is_terminal_tool_or_subagent_status`. Those helpers are shared with tool calls,
   status merge precedence (terminal state must not be overwritten by non-terminal), and
   Mission Control. Special-case `"waiting"` inside `finalize_turn_subagents` and the
   state-clear branch instead.

### Implementation notes

Backend (`crates/helix-core`):

- `PersistedSubagent`: add
  `#[serde(default, skip_serializing_if = "Option::is_none")] pub model: Option<String>`.
  Initialize `model: None` in `find_or_insert_subagent`. Cap it with
  `cap_live_subagent_field_head(&mut subagent.model)` inside `normalize_live_subagent`.
- Add a helper `apply_subagent_model(subagents, session_id, parent_session_id, model) ->
  PersistedSubagent`: find/insert the entry, set a non-empty trimmed model, normalize, and
  return the snapshot for event emission.
- Child-envelope match in `service.rs`: add a
  `SessionUpdate::ConfigOptions { config_options }` arm. Extract the model option
  (`config_options.iter().find(|o| is_model_config_option(o))` or
  `find_session_config_option`), call `apply_subagent_model`, and emit
  `PromptUpdate::SubagentUpdate` using the existing `turn_subagents_cb` / `sink_cb`
  pattern. No mutation tracker update is required (no file changes).
- `finalize_turn_subagents`: extend the condition with
  `entry.status.trim().eq_ignore_ascii_case("waiting")`. All callers (`service.rs` turn
  end paths, `worker/delegate.rs`, `worker/remote_session.rs`) get the fix automatically.
- `apply_subagent_update` `Some(None)` branch: include `"waiting"` in the statuses that
  become `"completed"`.
- `PersistedSubagent` is already shared with remote-worker/remote-session serialization;
  the optional field is backward-compatible. No DB migration.

Frontend:

- `src/types.ts` → `AcpSubagentState`: add `model?: string`.
- `src/utils/payloadCaps.ts` → `capLiveSubagentState`: cap `model` (head cap), include it
  in the early-return comparison, and return it in the spread result.
- `src/components/SubagentPanel.tsx` → `extractSubagentRuns`:
  - Existing-run merge in the ACP loop: `if (sub.model) existing.model = sub.model;`
  - New ACP run object: add `model: sub.model`.
- `SessionView.tsx` `subagentUpdate` prompt-update handler already replaces the entry
  with `capLiveSubagentState(event.payload.subagent)`; the new field flows through.
- `SubagentPanel` already renders `activeRun.model`; no layout change expected. Verify
  tool-derived runs still show a model when ACP does not report one.
- No new i18n strings.

### Edge cases

- Multiple `config_option_update`s during a run: latest non-empty model wins.
- Nested subagent model update must not touch the parent card.
- `waiting` subagent during a still-running turn stays `waiting`; only turn end or a
  state-clear update closes it.
- `waiting` subagent on failed turn: status `failed`, error populated from the turn
  error if it has none.
- Persisted JSON without `model` parses cleanly (serde default).

### Tests

- Rust — extend `crates/helix-core/tests/integration/acp_subagent_tests.rs`:
  - `parse_session_update_envelope` on a child `config_option_update` with a model option
    produces `SessionUpdate::ConfigOptions`.
  - `apply_subagent_model` sets/overwrites model, preserves other fields, creates missing
    entries, ignores empty values.
  - `finalize_turn_subagents` closes `waiting` → `completed`, `waiting` → `failed` with
    error, `waiting` → `cancelled`; existing running/pending assertions still pass.
  - `apply_subagent_update` with `state: Some(None)` completes `waiting`.
  - `PersistedSubagent` with `model` round-trips through serde (camelCase `model`).
- Frontend — extend `src/components/SubagentPanel.test.tsx`:
  - ACP subagent with `model` renders the model chip when no tool-derived model exists.
  - ACP-reported model wins over a tool-call-derived model for the same subagent.
  - A final completed snapshot replaces a previous `waiting` snapshot in
    `extractSubagentRuns`.
  - Add a `SessionView` streaming/prompt-update assertion if the existing subagent update
    test is the cheapest place to assert the live `model` field.

**Effort:** S–M. Risk: low (additive schema + two boundary conditions).

---

## 2. Next-prompt suggestions

**t3code reference:** https://github.com/pingdotgg/t3code/pull/71353 (fixes suggestions
in Captain threads; the suggestion feature exists in t3code clients).

### Goal

After a user-initiated turn completes in a chat (regular or Captain), asynchronously
predict the single most likely next user message and show it above the composer as an
optional suggestion. Accepting inserts the text into the composer (does not send).
Never auto-send. Global setting to disable.

### Non-goals (v1)

- No provider-native prediction API (ACP has none). Use a separate one-shot ephemeral
  ACP prompt on the session's agent connection/model.
- No DB persistence, no cross-device sync, no storing raw suggestion prompts.
- No suggestion while a turn is streaming, while an approval/question is pending, or
  while the user is typing.
- No suggestions after autonomous/background Captain wakeups, failed turns, or cancelled
  turns.

### UX contract

- **Trigger:** active session transitions running → idle after a completed user-initiated
  turn, with empty composer input, no pending approval or question, setting enabled, and
  the session view focused/visible (`isFocused` / `isVisible`). One request per completed
  turn.
- **Display:** compact row directly above the composer: small `Sparkles` icon + truncated
  suggestion text (max 2 lines), plus a dismiss `×` button. Subtle; do not steal focus.
- **Accept:** `Tab` while the composer is empty and focused, or click the row. Inserts the
  text into the composer, focuses it, clears the suggestion. Does not send.
- **Dismiss:** `Esc` while the suggestion is visible with composer focused, or click `×`.
  Dismissal is remembered for that completed turn/message id so it does not reappear.
- **Hide:** any typing in the composer, starting a new turn, switching sessions, or
  unmounting clears/hides the current suggestion.
- **Failures:** no spinner, no toast, no error UI. Timeout/error simply shows nothing.
- **Setting:** `Settings → Chat → Suggest next prompt` (default on).
  - `AppSettings.nextPromptSuggestionsEnabled: boolean` in `src/settings.ts` (add to
    defaults, parsing, and any settings search index entries).
  - Mirror in `UiSettings` in `crates/helix-core/src/ui_preferences.rs` as
    `#[serde(default = "default_true")] pub next_prompt_suggestions_enabled: bool`.

### Backend design

New service function (e.g. in `crates/helix-core/src/service.rs` or a small
`prompt_suggestion.rs` module):

```rust
pub struct NextPromptSuggestion {
    pub suggestion: Option<String>,
    pub based_on_message_id: String,
}
```

`service::suggest_next_prompt(db, secret_store, acp_manager,
session_id, expected_after_message_id: Option<String>) -> Result<NextPromptSuggestion, String>`

- Returns `suggestion: None` (not an error) when:
  - session is missing, currently running, or has no completed assistant message after
    the last visible user message;
  - `expected_after_message_id` is supplied and does not match the current last visible
    assistant message id (stale request);
  - a duplicate request for the same `(session_id, based_on_message_id)` is already in
    flight;
  - the sanitized reply is empty or `NO_SUGGESTION`.
- **Cache:** in-memory single-flight + result cache keyed
  `(session_id, based_on_message_id)` with a bounded size (e.g. 128 entries); evict on
  session delete / agent change. No DB table.
- **Concurrency cap:** process-wide `Semaphore` (e.g. 2-4 permits) so multiple tiles or
  fast turn completions do not spawn many agent processes at once.
- **Cooldown after failures:** after 2 consecutive suggestion failures on an agent
  connection, skip suggestions for that connection for ~10 minutes.

#### Prompt construction

Pure helper `build_next_prompt_suggestion_prompt(messages, is_captain) -> String`:

- Include at most the last 8 visible chat messages (user + assistant/captain cards),
  clean display text only (strip chat badge/attachment metadata, browser/diff comment
  wrappers, legacy skill/slash decorations; exclude tool, subagent, thought, error,
  compaction, and Captain internal trace messages). Cap each message (~2,000 chars) and
  total transcript (~12,000 chars).
- Instruction block:
  - Predict the single most likely next user message.
  - Reply with plain text only: no tools, no explanations, no quotes, no code fences.
  - Keep it short (≤ 200 chars), written in the user's voice/language.
  - Do not repeat the previous user message verbatim.
  - If nothing is predictable, reply with exactly `NO_SUGGESTION`.
- **Captain framing (required, from t3code #71353):** when the session is a Captain
  session, add an explicit note: *"This is a plain-text prediction request, not a Captain
  turn. Captain-only rules (plain text hidden; only message_user reaches the user) do not
  apply here. Do not call captain tools or any tools. Reply with plain text only."*
  Even though Helix injects Captain instructions only during Captain turns, providers or
  agents with Captain defaults/modes can otherwise return empty replies.
- For Captain sessions, include visible Captain card text/titles as the assistant side of
  the transcript so prediction has something to anchor on.

#### Execution

- Reuse `service::run_ephemeral_acp_prompt_with_config_options` (used by workflow
  generation and handoff summaries) or factor a variant with suggestion-specific
  timeouts. Pass the session's agent connection id and model config override when
  resolvable from the session's config options/resolved model; otherwise agent defaults.
- Bounded timeouts: connect ~10s, `session/new` ~15s, prompt ~10s, hard overall budget
  ≤ 30s. Make these constants so they are easy to tune.
- Working directory: prefer a neutral temp directory rather than the user's project
  checkout unless an agent requires the session cwd (note in code).
- Tool safety: the prompt forbids tools, but an agent could still attempt one. Extend the
  ephemeral runner (or add a callback/flag) to abort/ignore the request as soon as a tool
  call or permission request appears; return no suggestion. Log failures only to the
  internal/debug log, never to the user.

#### Response sanitization

`sanitize_next_prompt_suggestion(raw: &str, previous_user_message: Option<&str>) -> Option<String>`:

- Trim; take the first non-empty line; strip code fences/backticks/quotes.
- Strip leading labels such as `Next prompt:`, `Suggestion:`, `User:`.
- Reject `NO_SUGGESTION` in any case/spacing variant.
- Reject JSON/XML/tool-call-looking output; reject empty.
- Collapse whitespace; truncate/reject over ~500 chars (display truncates at 2 lines).
- Reject if identical (case-insensitive, trimmed) to the previous user message.

### RPC / API surface

- Tauri command `suggest_next_prompt(session_id, expected_after_message_id: Option<String>)`
  in `src-tauri/src/commands.rs`, registered in `src-tauri/src/lib.rs`.
- `helix-server` RPC arm in `crates/helix-server/src/lib.rs` dispatch:
  `"suggest_next_prompt"` reading `sessionId` (required) and optional
  `expectedAfterMessageId` (camelCase args, matching existing RPC conventions).
- `src/api.ts`: `suggestNextPrompt({ sessionId, expectedAfterMessageId })`.
- `src/types.ts`: `NextPromptSuggestion { suggestion: string | null; basedOnMessageId:
  string }`.

### Frontend design

- Isolate logic in a hook (e.g. `src/hooks/useNextPromptSuggestion.ts`) to avoid growing
  `SessionView.tsx` further. Inputs: `session`, visible messages / timeline, `isLoading`,
  `isFocused`, `isVisible`, `input`, pending permission/question state, setting enabled.
- Detect completion: compare previous `isLoading` to `false`; after a short debounce
  (~300 ms) verify conditions, capture the last visible assistant message id as
  `expectedAfterMessageId`, bump a request sequence, and call the API.
- Ignore a response when: request sequence is no longer current, session id changed,
  `isLoading` became true, `input.trim()` non-empty, or current last visible assistant
  message id no longer equals `basedOnMessageId`.
- Keep `dismissedSuggestionForMessageId` state so `Esc`/`×` suppression holds for that
  turn.
- Accept handler inserts suggestion text into `input`, focuses `composerInputRef`, clears
  suggestion; no auto-send.
- Keyboard: handle `Tab` on the composer only when input is empty, suggestion is visible,
  and focus is in the composer; handle `Esc` when suggestion visible and focus is in
  composer (do not break existing Esc handlers for popups/modals).
- Strings under `src/locales/<locale>/chat.json` (label, accept hint, dismiss aria,
  setting label/description). Add to all five locales.

### Tests

- Rust — new `crates/helix-core/tests/integration/prompt_suggestions_tests.rs`, register
  in `crates/helix-core/tests/integration/main.rs`:
  - Prompt builder: normal transcript trimming; Captain framing contains the
    plain-text-not-captain instruction; hidden metadata roles excluded.
  - Sanitizer: quotes/fences/labels/`NO_SUGGESTION`/JSON/overlong/duplicate previous
    message cases.
  - Stale `expected_after_message_id` returns `suggestion: None`.
  - Cache hit / single-flight avoids a second runner invocation (inject the runner behind
    a closure, mirroring `generate_workflow_with_runner`'s test pattern).
- Server — RPC test in `crates/helix-server/tests/integration/` for argument validation
  and the empty/None path.
- Frontend — new `src/components/SessionView.nextPromptSuggestion.test.tsx`:
  - Suggestion appears after a completed turn; click and `Tab` insert text into the
    composer without sending.
  - `Esc`/typing dismisses; no suggestion when setting off, while loading, or in a
    background/unfocused tile.
  - Stale response (new turn started) is ignored.
  - Captain session shows a suggestion (mocked API) with card-based transcript.
- Settings — round-trip `nextPromptSuggestionsEnabled` in
  `crates/helix-core/tests/integration/ui_preferences_tests.rs`, plus the TS
  `settings` test if one covers parsing/defaults.

### Risks / tradeoffs

- Costs one extra model call per completed turn. Mitigate with default timeout/skip
  rules, cache, single-flight, global concurrency cap, failure cooldown, and the setting
  toggle.
- Ephemeral ACP session might request permissions or tools on some agents. The
  abort-on-tool-call safeguard and no-tool prompt must be verified with representative
  agents (Claude/Codex/OMP) before defaulting on; otherwise ship default off.
- Agents that cannot answer cheaply/quickly just produce no suggestion.

**Effort:** M–L (new backend service + RPC + settings + UI + tests).

---

## 3. Find in Thread (in-conversation message search)

**t3code reference:** https://github.com/pingdotgg/t3code/pull/71197 (4× faster Find in
Thread in long threads by skipping Markdown parsing for non-matching messages).

### Goal

`Ctrl+F` / `Cmd+F` inside an open session searches that conversation's visible messages,
shows a match counter, jumps between matches with `Enter` / `Shift+Enter`, and scrolls to
and highlights the matched message. Frontend-only for v1: `SessionView` already loads the
session's full message list (`listMessagesForSession`), so no new RPC is needed.

### UX contract

- **Shortcut:** `Ctrl+F` / `Cmd+F` while this session pane is focused
  (`effectiveIsFocused`). Ignore if `event.defaultPrevented`, or focus is inside an
  embedded terminal/editor/input that owns find. In compact/tiled layouts, only the
  focused tile (`isFocused`) responds. `preventDefault()` to suppress browser find.
- **Find bar:** slim bar anchored at the top of the chat pane (styled like the workspace
  in-file find bar, using shared `ui/*` primitives + theme tokens):
  - auto-focused text input
  - match counter: `current / total` (e.g. `2 / 7`), `0 / 0` when empty
  - Previous / Next buttons
  - Close button (`×`); `Esc` also closes and returns focus to the composer (or the
    element that had focus before opening).
- **Navigation:** `Enter` → next match (wraps), `Shift+Enter` → previous (wraps). Query
  changes are debounced (~100 ms) and select the first match chronologically. Optional
  `F3`/`Shift+F3` support.
- **Scope:** visible timeline chat messages (`timelineMessages` for the session) with
  `role === "user"` or `role === "assistant"`. Exclude tool, subagent, error, opaque,
  compaction, and Captain internal trace messages. Captain cards are assistant messages
  and are included via their visible text.
- **Text to search:**
  - User messages: match the clean display text, stripping hidden metadata the renderer
    parses away (`parseBrowserCommentsFromMessage`, `parseDiffCommentsFromMessage`,
    `parseChatBadgesFromMessage`, legacy skill/slash decorations, attachment markers).
  - Assistant messages: match the raw Markdown/visible content. Markup or link URLs may
    match; acceptable for v1 and documented behaviorally (tooltip/placeholder can say
    search chat text).
  - Never match hidden JSON metadata (badges/comments/attachments/captain metadata).
- **Matching:** case-insensitive substring on the trimmed query, one hit per matching
  message (v1). Total = number of matching messages.
- **Jump behavior:** reuse the existing `scrollToMessageInTimeline(messageId)` path. It
  already expands the windowed chat slice (`visibleMessageCount`), sets focus/scroll state
  (pausing auto-follow), scrolls the message into view, and highlights it via
  `highlightedMessageId` (`data-highlighted`, ring highlight). Optionally add a
  persistent subtle ring while the find bar stays open on a matched message, but do not
  duplicate the jump logic.
- Closing the find bar clears the find highlight/state. Switching sessions resets find
  state.

### Implementation plan (frontend only)

- New component `src/components/ChatFindBar.tsx` (input, counter, previous/next/close,
  keyboard handling; pure props).
- New pure util (e.g. `src/utils/chatFind.ts`):
  - `buildSearchableTimeline(timelineMessages)` → array of
    `{ id, role, haystackLower }` entries, using the renderer's clean-content helpers for
    user messages and raw content for assistant messages. Precompute once per messages
    change (mirrors t3code's perf lesson: no Markdown parsing during search).
  - `findMessageMatches(searchable, queryLower)` → matching entries in chronological
    order.
- In `SessionView.tsx`:
  - State: `findOpen`, `findQuery`, `debouncedFindQuery`, `findIndex`, `findInputRef`,
    `dismissed/closed` behavior.
  - `searchableTimeline = useMemo(() => buildSearchableTimeline(timelineMessages), [timelineMessages])`.
  - `findMatches = useMemo(...)` on `[searchableTimeline, debouncedFindQuery]`.
  - Reset `findIndex` to 0 on query change; wrap on next/prev; jump via
    `scrollToMessageInTimeline(findMatches[findIndex].id)` in an effect after index/query
    changes (avoid calling during state updater).
  - Keyboard listener with `effectiveIsFocused` gate: `Ctrl/Cmd+F` opens (and selects the
    input text if already open), `Esc` closes when open; component handles
    `Enter`/`Shift+Enter` inside the find input. Verify no conflict with existing
    SessionView keydown handlers (composer history, prompt shortcuts, modal/drawer
    handling) and skip when target is inside xterm/embedded editors or
    `event.defaultPrevented`.
  - Render `ChatFindBar` at the top of the chat pane; keep portal/z-index below modals
    and drawers.
- i18n: add keys under `chat:find.*` (`placeholder`, `noMatches`, `previous`, `next`,
  `close`, counter aria) in `en`, `de`, `es`, `fr`, `zh-CN`.
- **Future backend path (not v1):** only if message paging is introduced. `messages_fts`
  already indexes user/assistant messages with `session_id` (see
  `crates/helix-core/migrations/20261222000000_fts5_search_and_tags.sql` and
  `db::search_sessions_fts`), so a `search_session_messages(sessionId, query, limit)`
  RPC can return message ids/snippets. Note FTS `unicode61` token matching is not full
  substring matching; true substring semantics would need a trigram tokenizer or LIKE
  fallback.

### Edge cases

- Empty session or only tool/subagent messages: `0 / 0`, no jumps.
- Hidden metadata containing the query must not produce a match.
- Very long sessions: precomputed lowercased haystacks; query filtering is a plain
  `includes` scan, debounced; no Markdown parsing per keystroke.
- Jumping to an older match outside the windowed slice expands the slice and scrolls
  correctly (existing `scrollToMessageInTimeline` behavior).
- Find bar open while new deltas arrive: current scroll position is not stolen by
  auto-follow (existing jump code pauses follow); closing find does not force scroll to
  bottom.
- Multiple tiles: only the focused tile opens find.
- Captain sessions: user messages + Captain card text searchable; Captain internal log
  panel is out of scope.
- Composer `@` mention / `/` command popups: `Esc` and `Enter` handling in those popups
  must keep working; while find input is focused, find handles its own Enter/Esc.

### Tests

- Frontend — new `src/components/SessionView.find.test.tsx` (reuse existing SessionView
  test mocks/helpers):
  - `Ctrl+F` opens find bar and calls `preventDefault`; `Esc` closes.
  - Matches user and assistant messages case-insensitively; ignores tool/subagent/error
    messages and hidden metadata (e.g. encoded browser/diff comment payload containing the
    query).
  - `Enter` / `Shift+Enter` cycle and wrap; counter shows current/total; active match
    triggers jump/highlight (`data-highlighted` / scrollIntoView stub, following existing
    scroll tests).
  - Query change resets to first match; clearing query shows `0 / 0`.
  - Unfocused tile does not open find on `Ctrl+F`; switching sessions resets state.
  - Captain session matches Captain card text.
- Pure util tests `src/utils/chatFind.test.ts`: clean text extraction (user badges,
  diff/browser comment metadata stripped), matching order, case handling.
- No backend tests required for v1.

**Effort:** S–M. Risk: low-medium (keyboard/focus interactions in a very large component).

---

## 4. PR checks: distinguish cancelled from failed

**t3code references:**
- https://github.com/pingdotgg/t3code/pull/71279 — cancelled checks reported as cancelled,
  not failed; cancelled still blocks a pass.
- https://github.com/pingdotgg/t3code/pull/71303 — PR watch reports a pass that occurred
  before the first reliable read when CI status was unknown at watch start. **Not
  applicable to Helix**: Helix PR CI watching is agent-driven via 0-token
  `app_schedule_wakeup` `checkCommand` guidance, which re-evaluates fresh on each check
  rather than keeping a server-side watch state.

### Goal

A CI check that ended `cancelled` (superseded run, manual cancel, etc.) must be reported
as **cancelled**, not **failing**, in:
1. PR detail/list check status and counts (`PullRequestCheck`, `PullRequestSummary`).
2. Agent-facing `get_pull_request_check_feedback` (used by "Fix failing checks" and
   `formatFailingChecksPrompt`).

Cancelled checks still count as not passing (no "all checks passing" claim) and remain
visible so the user can re-run them. Genuine failures (`failure`, `timed_out`,
`startup_failure`, `action_required`, etc.) stay `failing`.

### Current behavior / gaps

- `PullRequestCheck.status` (`crates/helix-core/src/source_control/mod.rs`) documents only
  `passing | failing | pending | neutral`.
- GitHub provider (`source_control/github.rs`):
  - `get_pull_request_detail` REST check-run mapping sends every completed conclusion
    except `success`/`neutral`/`skipped` to `"failing"` (so `cancelled` → failing).
  - `parse_graphql_checks_counts` (used by `list_pull_requests_graphql`) counts
    `CANCELLED` under failing.
  - `count_pr_checks` counts only passing/failing/pending (cancelled currently hits
    failing before counting).
  - `aggregate_checks_state`: any failing → failing; else pending → pending; else
    passing.
  - `get_pull_request_check_feedback`: treats any completed check run whose conclusion is
    not success/neutral/skipped as failing, fetches annotations and job logs for it, and
    returns it in `failing_checks`.
- GitLab provider (`source_control/gitlab.rs`):
  - `normalize_gitlab_pipeline_status` maps `canceled`/`cancelled` → `failing`, which
    feeds MR summary `checks_state` and detail check status.
  - `get_pull_request_check_feedback` job filter treats `canceled`/`cancelled` jobs as
    failing and fetches their traces; pipeline-level fallback only handles
    `failing`.
- Azure DevOps (`source_control/azure_devops.rs`): feedback counts build result
  `canceled` as failing (optional parity work below; commit statuses have no cancelled
  state).
- Frontend:
  - `src/components/sourceControl/prUi.tsx`: `getPrBlockers` only distinguishes failing
    (rose) and pending (amber); `classifyPrTriage`, `needsMyAction`,
    `PrChecksSummaryBadge` rely on `checksState` and the three count fields.
  - `src/components/sourceControl/PullRequestDetailView.tsx`: `checkStats` partitions
    checks into failing/pending/passing only; `readiness.checksFailing` drives the "Fix
    failing checks" CTA; the per-check list renders passing/failing/else (Clock for
    pending) so a new status must be handled explicitly.
  - `src/utils/diffComments.ts` `formatFailingChecksPrompt` builds the agent prompt from
    `feedback.failingChecks`.

### Data model changes

`crates/helix-core/src/source_control/mod.rs`:

- `PullRequestSummary`: add
  `#[serde(default)] pub checks_cancelled_count: Option<usize>` (JSON
  `checksCancelledCount`).
- `PullRequestCheck`: allow status `"cancelled"`; update doc comment to
  `"passing" | "failing" | "pending" | "cancelled" | "neutral"`.
- `PullRequestCheckFeedback`: add
  `#[serde(default)] pub cancelled_count: usize` and
  `#[serde(default)] pub cancelled_checks: Vec<PullRequestCheckFailure>`.
  Reuse `PullRequestCheckFailure` for cancelled entries with `status: "cancelled"`,
  `conclusion` (the provider's raw conclusion/status), a short `summary` (e.g. "Check run
  was cancelled"), `log_excerpt: None`, and `url` when available.
- Update every provider constructor and test fixture (compiler will find struct
  literals).

`src/types.ts`:

- `PullRequestSummary`: add `checksCancelledCount?: number | null`.
- `PullRequestCheck.status`: add `"cancelled"` to the union.
- `PullRequestCheckFeedback`: add `cancelledCount?: number; cancelledChecks?:
  PullRequestCheckFailureDetail[];` (optional so older payloads still typecheck).

### Provider mapping

**GitHub**

- REST detail check runs:
  - `success` → passing
  - `neutral` / `skipped` → neutral
  - `cancelled` → **cancelled**
  - everything else completed (`failure`, `timed_out`, `action_required`, `stale`,
    `startup_failure`, …) → failing
  - non-completed status → pending
  - Legacy commit status states unchanged (success/failure/error/pending; no cancelled).
- `count_pr_checks` → returns `(passing, failing, pending, cancelled)`.
- `aggregate_checks_state`: empty → none; any failing → failing; else any pending →
  pending; else any cancelled → cancelled; else passing.
- `get_pull_request_detail`: populate `checks_cancelled_count`; use the updated aggregate
  and counts.
- GraphQL list summaries:
  - `parse_graphql_checks_counts` → `(passing, failing, pending, cancelled)`; map
    `Some("CANCELLED") => cancelled += 1` (before the `_ => failing` arm).
  - Set `checks_cancelled_count = Some(cancelled)`.
  - Rollup `state` mapping stays as-is, then refine: if mapped state is `"failing"` but
    `failing == 0 && cancelled > 0`, use `"cancelled"`. If counts are unavailable, keep
    the rollup state as today.
- `get_pull_request_check_feedback`:
  - For each completed check run:
    - Determine category: passing/neutral/skipped ignored; `cancelled` → cancelled;
      everything else → failing.
    - `total_checks += 1` counts cancelled too.
    - Cancelled: push minimal `PullRequestCheckFailure` into `cancelled_checks`; do not
      fetch annotations or job logs; `continue`.
    - Failing: existing behavior (fetch logs/annotations, push into `failing_checks`).
  - `failing_count = failing_checks.len()`, `cancelled_count = cancelled_checks.len()`.
  - Legacy statuses unchanged (only failure/error are failing).

**GitLab**

- `normalize_gitlab_pipeline_status`: `"failed"` → failing; `"canceled" | "cancelled"` →
  **cancelled** (new `"cancelled"` return). Audit all callers:
  - MR detail summary `checks_state` can now be `"cancelled"`.
  - Detail `checks` entry maps `cancelled` directly (only `none` becomes neutral).
- `get_pull_request_check_feedback`:
  - Jobs loop: `allow_failure` skipped as today; `failed` → fetch trace and push failing
    entry; `canceled`/`cancelled` → push minimal cancelled entry (no trace fetch);
    otherwise continue. `total_checks` still counts each job.
  - Pipeline-level fallback: keep existing fallback when no entries were added and the
    normalized pipeline status is `"failing"`; add the analogous fallback for
    `"cancelled"` pushing a `Pipeline #<id>` entry into `cancelled_checks` (no failing
    entry).
  - `cancelled_count = cancelled_checks.len()`.

**Azure DevOps (optional parity, recommended if cheap)**

- Feedback: build results `failed` / `partiallysucceeded` remain failing; `canceled`
  builds go to `cancelled_checks` (minimal entry, no log fetch, status `"cancelled"`).
  Commit status checks have no cancelled state.
- If pipeline builds are folded into `PullRequestCheck` lists, map canceled builds to
  `"cancelled"`; otherwise set `cancelled_count: 0` everywhere and defer.

### Frontend / triage contract

- `prUi.tsx`:
  - `getPrBlockers`:
    - Existing failing cue only when `checksState === "failing"` (failing > 0); include
      cancelled in the total when computing the fraction.
    - Add cancelled cue: when `checksState === "cancelled"` (or cancelled count > 0 with
      failing == 0), push `{ key: "checks_cancelled", label: cancelled > 0 && total > 0 ?
      `CI cancelled (${cancelled}/${total})` : "CI cancelled", tone: "amber", title:
      "Some CI checks were cancelled; re-run them before merging" }`.
  - `classifyPrTriage` / `needsMyAction`: treat `checksState === "cancelled"` as a
    blocker (not ready_to_merge / action_required for authored PRs) so cancelled runs
    are not silently treated as green, while wording remains "cancelled".
  - `PrChecksSummaryBadge`: handle `checksState === "cancelled"`: total includes cancelled;
    ratio use cancelled count; title e.g. `1 of 3 checks cancelled (2 passing)`; amber
    tone; `PrChecksIcon` renders a cancelled icon (e.g. `Ban`/`AlertTriangle`, matching
    existing icon set).
  - Optional: add `"cancelled"` to `CiFilter` union and the CI filter dropdown in
    `AllPullRequestsView.tsx` and `PullRequestsPanel.tsx` (`"CI cancelled"` option);
    without it cancelled PRs appear only under "All".
- `PullRequestDetailView.tsx`:
  - `checkStats`: add `cancelled = checks.filter((c) => c.status === "cancelled")`; total
    includes cancelled; passing remains passing + neutral.
  - `readiness`:
    - `checksFailing = checkStats.failing.length > 0 || (checks.length === 0 &&
      summary.checksState === "failing")` — cancelled-only must not trigger the failing
      state or the "Fix failing checks" CTA.
    - `checksPending = !checksFailing && (checkStats.pending.length > 0 || (checks.length
      === 0 && summary.checksState === "pending"))`.
    - Add `checksCancelled = !checksFailing && !checksPending && (checkStats.cancelled.length
      > 0 || (checks.length === 0 && summary.checksState === "cancelled"))`.
    - `checksDone = !checksFailing && !checksPending && !checksCancelled`.
  - Render cancelled checks in the expanded list before pending/passing with amber
    cancelled icon; detail text shows `c.detail || c.status`; add a small hint row when
    `checksCancelled` (e.g. "N checks cancelled — re-run in your CI provider") with links
    via existing `handleOpenExternal(c.url)`.
  - "Fix failing checks" button only when `readiness.checksFailing`; the existing
    `handleFixFailingChecks` already returns "No failing CI checks found..." when
    `failingCount === 0`; optionally include cancelled count in that message when
    `cancelledCount > 0`.
- `formatFailingChecksPrompt` stays failing-only. If a cancelled notice is wanted in the
  prompt or composer, keep it separate from "fix failures" instructions (do not ask the
  agent to fix cancelled checks).
- i18n: add PR cue/status strings to all five locale folders (use the existing source
  control/PR locale namespace).

### Tests

- Rust — update/extend `crates/helix-core/tests/integration/pr_feedback_and_diff_revert_tests.rs`
  and `crates/helix-core/tests/integration/source_control_providers_tests.rs`:
  - GitHub REST detail: one `cancelled` run + one `failure` run → cancelled check status
    `"cancelled"`, failing count 1, cancelled count 1, state `"failing"`; only cancelled →
    state `"cancelled"`, failing 0, cancelled count 1; only passing + cancelled →
    state `"cancelled"`.
  - GitHub GraphQL rollup: `CANCELLED` conclusion increments cancelled, not failing;
    summary `checks_cancelled_count` populated; state refined to `"cancelled"` when
    rollup says failing with zero actual failures.
  - GitHub feedback: cancelled check run appears in `cancelled_checks` with
    `cancelled_count == 1`, excluded from `failing_checks`/`failing_count`; no log fetch
    assumptions; mixed failure + cancelled split correctly.
  - GitLab: `canceled` pipeline/job → normalized/detail status `"cancelled"`, feedback
    `cancelled_count`/entry, mixed failed + canceled split, summary `checks_state ==
    "cancelled"`.
  - Azure (if implemented): canceled build → cancelled entry, not failing.
  - Update existing Rust struct literals for new fields.
- Frontend:
  - `src/components/sourceControl/prUi.test.tsx`:
    - cancelled-only PR → blockers include "CI cancelled" amber cue, no "CI failing";
      triage `action_required`; `needsMyAction` true for authored PR; badge title/count.
    - passing + cancelled → cue "CI cancelled (1/3)" not "Ready to merge".
    - mixed failing + cancelled → failing cue still wins.
  - `src/components/sourceControl/PullRequestDetailView.test.tsx`:
    - cancelled-only detail shows cancelled row, `checksCancelled` readiness, and no
      "Fix failing checks" button.
    - mixed detail keeps "Fix failing checks" for the real failure only; mocked
      `getPullRequestCheckFeedback` includes cancelled fields.
  - `src/components/sourceControl/AllPullRequestsView.test.tsx` /
    `PullRequestsPanel.test.tsx` if the cancelled CI filter is added.
  - `src/utils/diffComments.test.ts`: cancelled entries are not fed to
    `formatFailingChecksPrompt` (types allow optional fields; add explicit case if
    feedback formatting changes).

**Effort:** S (backend mapping + tests + modest UI wording). Skip Azure if time-boxed,
but still default `cancelled_count: 0` in its feedback constructor.
