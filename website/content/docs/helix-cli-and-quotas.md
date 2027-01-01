# Headless CLI (`helix-cli`) & Provider Quotas

Helix ships with **`helix-cli`**, a headless command-line runner for executing your configured ACP agents non-interactively in shell scripts, local workflows, and CI/CD pipelines, alongside built-in **Provider Rate-Limit & Quota Visibility** across the desktop UI, web UI, and CLI.

---

## Headless `helix-cli`

`helix-cli` reuses the exact same ACP agent connections, SQLite database, secrets, and remote `helix-server` backends you already configure in Helix.

### Subcommands

| Command | Purpose |
|---|---|
| `helix-cli [run] [OPTIONS] -p <PROMPT>` | Run a non-interactive prompt against a configured ACP agent (also accepts a positional prompt or piped `stdin`). |
| `helix-cli agents [--db <PATH> \| --server <URL>] [--format text\|json]` | List configured ACP agents from a local database or remote `helix-server`. |
| `helix-cli quota [--provider <NAME>] [--refresh] [--server <URL>] [--token <TOKEN>] [--format text\|json]` | Query rate-limit and quota status for supported model providers. |
| `helix-cli workflow validate <PATH>... [--format text\|json] [--strict] [--db <PATH>] [--project <ID>]` | Validate workflow files (`.yaml`, `.yml`, `.md`) statically or with catalog-aware database checks. |

### Flags & Environment Variables

| Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `-p`, `--prompt <TEXT>` | - | *(or positional / `stdin`)* | Prompt text to send to the ACP agent |
| `-a`, `--agent <ID_OR_NAME>` | `HELIX_AGENT` | Default agent | Target ACP agent connection by ID or name |
| `--cwd <DIR>` | - | Current directory | Working directory passed to the agent |
| `--db <PATH>` | `HELIX_DB` | Local Helix DB | Path to a local Helix SQLite database |
| `--server <URL>` | `HELIX_SERVER_URL` | - | Run against a remote `helix-server` instead of local DB |
| `--token <TOKEN>` | `HELIX_SERVER_TOKEN` | - | Bearer token for authenticating to `--server` |
| `--session <ID>` | - | New session | Continue an existing session ID |
| `-f`, `--format <FMT>` | - | `text` | Output format: `text`, `json`, or `ndjson` (shorthands: `--json`, `--ndjson`) |
| `--output-schema <PATH\|JSON>` | - | - | JSON Schema file path or inline JSON used to validate structured output |
| `--permission-policy <POLICY>` | - | `deny-all` | Tool permission policy: `allow-all`, `read-only`, `deny-all`, or `allow:tool1,tool2` |
| `-c`, `--config <KEY=VALUE>` | - | - | Set an ACP `configOption` (repeatable, e.g. `-c model=...`) |
| `--timeout <SECONDS>` | - | `300` | Maximum execution time before timing out |
| `--strict` | - | `false` | Treat workflow validation warnings as failures (`workflow validate`) |
| `--project <ID>` | - | - | Project ID context for `workflow validate --db` (requires `--db`) |
| `-V`, `--version` | - | - | Print `helix-cli` version |
| `-h`, `--help` | - | - | Print CLI usage help |

### Common Workflows

#### Run a Local Prompt or Pipe Diffs via `stdin`

```bash
# Direct prompt with explicit agent and read-only tool permissions
helix-cli -a "Claude Code" --permission-policy read-only \
  -p "Summarize the architecture of crates/helix-core"

# Pipe git diff into stdin
git diff main | helix-cli -a "Codex" -p "Review this diff for regressions and edge cases"
```

#### Structured Output Validation & Streaming (`--output-schema`, `--ndjson`)

Use `--output-schema` in CI pipelines to guarantee that the agent's final output matches a JSON Schema before downstream steps consume it:

```bash
helix-cli -a "Claude Code" \
  --format json \
  --output-schema ./ci/review-schema.json \
  --permission-policy read-only \
  -p "Audit the changed files and return findings matching the schema"
```

Pass `--ndjson` (or `--format ndjson`) when you want line-delimited JSON events streamed to stdout as the agent works.

#### Validate Workflows (`workflow validate`)

Validate one or more workflow files or directories recursively. Directories collect `.yaml`, `.yml`, and `.md` files in deterministic sorted order and ignore other extensions:

```bash
# Static validation of every workflow in a directory
helix-cli workflow validate .helix/workflows

# Machine-readable validation for CI
helix-cli workflow validate .helix/workflows/feature-development.yaml --format json
```

Text output prints per-file status plus each diagnostic (severity, code, line number when present, field path, and message) and a final valid/invalid summary. JSON output prints one object with top-level `valid`, `strict`, `files`, and flattened `diagnostics` (each including `file`).

Pass `--db <PATH>` to run catalog-aware checks for agent references, model availability, and target nodes. `--project <ID>` supplies project context and requires `--db`. Pass `--strict` to treat warnings as failures. Invalid workflows exit with code `3` while still writing JSON to stdout.

#### Run Against a Remote `helix-server`

Point `helix-cli` at an always-on [headless `helix-server`](remote-headless-pwa) using `--server` and `--token` (or `HELIX_SERVER_URL` and `HELIX_SERVER_TOKEN`):

```bash
export HELIX_SERVER_URL="http://100.x.y.z:7878"
export HELIX_SERVER_TOKEN="<device-bearer-token>"

helix-cli agents --format json
helix-cli -a "Codex" --cwd /srv/my-repo -p "Run cargo test and report any failures"
```

### CI-Friendly Exit Codes

`helix-cli` returns distinct exit codes so scripts and CI jobs can branch reliably on the outcome:

| Exit Code | Meaning |
|---|---|
| `0` | Success |
| `1` | Runtime, agent, or network error |
| `2` | Invalid CLI usage or missing prompt |
| `3` | Workflow or schema validation failed (`--output-schema` or `workflow validate`) |
| `4` | Execution timed out (`--timeout` exceeded) |
| `5` | Specified agent not found |

---

## Provider Rate Limits & Quota Visibility

Helix monitors active rate-limit windows and remaining quotas across your configured AI providers so you can spot throttling before a long coding session or Teamwork run stalls.

### Supported Providers

- **Claude**
- **Codex**
- **Gemini**
- **Antigravity**

### Where to View Provider Quotas

1. **Chat Composer Quota Badge**: A compact badge in the composer status bar displays the active provider's remaining quota percentage and reset countdown. Click the badge to open an anchored detail popover with per-window breakdowns and a manual **Refresh** button.
2. **Usage & Statistics Modal**: Open **Usage & Statistics** to view the expanded **Provider Rate Limits & Quotas** section alongside your `24h`, `7d`, `30d`, and `All` token usage and performance metrics.
3. **CLI (`helix-cli quota`)**: Inspect provider quotas from scripts or terminals:

```bash
# View all providers
helix-cli quota

# Force-refresh a specific provider as JSON
helix-cli quota --provider claude --refresh --format json
```

### Caching & Rate-Limit Resilience

Helix's `ProviderQuotaService` is designed to stay lightweight and avoid triggering extra provider limits:

- **120-Second Per-Provider Cache**: Quota responses are cached for 120 seconds per provider (bypassable on demand via the UI refresh button or `--refresh`).
- **HTTP `429` Exponential Backoff**: If a quota endpoint returns HTTP `429` or a `Retry-After` header, Helix backs off automatically starting at **60 seconds** up to a maximum of **1800 seconds** (30 minutes).
