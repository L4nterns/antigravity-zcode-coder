# zcode-coder 1.0.0

Cross-platform, zero-dependency Antigravity (AGY) plugin that pairs **Antigravity planning, review, and verification** with **ZCode implementation and test execution**. Works on Windows, macOS, and Linux with any coding model configured in ZCode (DeepSeek, GLM, Claude, OpenAI, or custom providers).

- **Plugin enabled**: `rules/AGENTS.md` routes substantive local workspace coding to `zcode_code` while keeping Q&A, planning, small single-file edits, host configs, and independent verification in Antigravity.
- **Plugin disabled**: Antigravity returns to standard single-agent behavior.

## Architecture

- **Zero runtime dependencies**: Node.js 18+ built-ins only (`no npm install`).
- **Persistent stdio bridge**: communicates with ZCode `app-server --stdio` over NDJSON RPC, with 15-minute idle reaping, 10-minute idle / 30-minute max turn watchdogs, and full process-tree cleanup (`taskkill /T /F` on Windows, process-group signals on macOS/Linux).
- **Cross-OS ZCode discovery**: resolves `ZCODE_CLI` -> `PATH` -> ZCode Desktop bundle `resources/` -> standard POSIX bin paths (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`), injecting built-in and personal provider config paths automatically.
- **3-tier prompt boundaries**: `rules/AGENTS.md` (compact routing policy) -> `skills/zcode-coder/SKILL.md` (delegation and verification workflow) -> `skills/zcode-coder/references/models-and-sessions.md` (model precedence, permission recovery, and session management).
- **Fail-closed safety**:
  - `cwd` validation rejects relative paths, filesystem roots, the user home directory, OS system directories, and paths outside `ZCODE_ALLOWED_ROOTS`.
  - `guarded` mode (default) auto-allows normal workspace work and denies escalated actions fail-closed; three denials in one turn stop the session (`status: "permission_loop"`).
  - MCP `notifications/cancelled` aborts in-flight setup and turn requests and sends `session/stop`.
  - Tool outputs are redacted for secrets, UTF-16 surrogate-safe, and capped at 16,000 characters using head+tail truncation (keeping the first 5 and last 25 tool trace entries on long turns).

## MCP Tools

| Tool | Key Arguments | Purpose |
| :--- | :--- | :--- |
| `zcode_health` | *(none)* | Report OS, Node version, discovered ZCode binary/version, RPC readiness, and configured models. |
| `zcode_models` | `action?` (`list` \| `select` \| `clear`), `model?`, `thoughtLevel?` | List ZCode's configured models and reasoning levels, or persist/clear the plugin's default model. |
| `zcode_code` | `prompt`, `cwd`, `sessionId?`, `mode?`, `model?`, `thoughtLevel?`, `waitSeconds?` | Run a coding turn (waits 5-150s, default 120s; returns `status: "running"` if still active). |
| `zcode_wait` | `sessionId`, `waitSeconds?` | Continue waiting on a `status: "running"` turn without resending the prompt. |
| `zcode_stop` | `sessionId` | Send `session/stop` to cancel an active turn (`status: "stopped"`) and return partial progress. |
| `zcode_sessions` | `cwd?`, `limit?` (1-50) | List recent sessions shared with ZCode Desktop, optionally filtered by workspace `cwd`. |
| `zcode_read` | `sessionId`, `cwd?`, `messageLimit?` (1-50) | Inspect session status, mode, context window usage, and recent messages. |
| `zcode_fork` | `sessionId`, `messageId?` \| `checkpointId?` | Branch an idle session from its latest checkpoint, a `messageId`, or a `checkpointId` (mutually exclusive). |

## Installing (Windows / macOS / Linux)

Copy the plugin files (excluding `.git/`) into a folder named `zcode-coder` inside your Antigravity global plugins directory:

- **Windows**: `%USERPROFILE%\.gemini\config\plugins\zcode-coder\`
- **macOS / Linux**: `~/.gemini/config/plugins/zcode-coder/`

Keep the directory name `zcode-coder` so `customization://zcode-coder` links and plugin settings resolve consistently. Enable or disable the plugin live from **Customizations > Plugins** (`customization://zcode-coder`).

`mcp_config.json` uses Antigravity's `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` variables with zero manual path editing:

```json
{
  "mcpServers": {
    "zcode": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/bin/zcode-mcp-server.js", "--data-dir=${PLUGIN_DATA}"]
    }
  }
}
```

Antigravity namespaces the server as `zcode-coder_zcode`. Newly installed plugins load automatically; if you update `bin/*.js` while Antigravity is already running, restart `zcode-coder_zcode` from **Additional Options (...) > MCP Servers**.

### Prerequisites

1. **Node.js 18+** available as `node` in `PATH`.
2. **ZCode Desktop or CLI** installed and configured with at least one coding model.

### Quick Diagnostic

```bash
node bin/zcode-bridge.js
```

## Model Selection

ZCode's configured providers and models are the single source of truth:

- `zcode_models({ action: "list" })` queries ZCode's live runtime catalog (`providerId/modelId` keys, context windows, and supported `reasoningLevels`), falling back to merging `zcode-builtin.json` and `provider_config.json` on disk when the runtime is unreachable.
- `zcode_models({ action: "select", model: "providerId/modelId", thoughtLevel: "..." })` validates the model (and optional `thoughtLevel` when advertised) and saves it in `settings.json` as the plugin default. If a model's catalog entry advertises no `reasoningLevels`, selection succeeds with an unverified-level warning and validates against ZCode's runtime on the next live turn.
- `zcode_models({ action: "clear" })` removes the saved plugin default so new sessions use ZCode's own default again.

You can also switch models visually in the **ZCode Models** MCP App, available from Antigravity's side-pane `+` menu, left sidebar, or when `zcode_models` runs in chat (where Antigravity may open or update it in the side pane).

### Precedence & Session Reuse

Per-turn precedence (highest first):

1. Explicit `model` / `thoughtLevel` arguments on `zcode_code`.
2. Saved plugin selection from **ZCode Models** or `zcode_models` `select`.
3. ZCode's local default model when no plugin selection is saved.

Because ZCode's `session/setModel` and `session/setThoughtLevel` are session-scoped:

- With a plugin selection saved, a per-call `model` or `thoughtLevel` overrides only that turn; the next turn on that session without overrides re-applies the saved plugin selection.
- With no plugin selection saved, a per-call `model` or `thoughtLevel` updates that reused session until changed again, while new sessions still use ZCode's default.
- Passing `model` explicitly on `zcode_code` does not inherit the plugin's saved `thoughtLevel`; pass `thoughtLevel` explicitly or omit it for that model's default.

## Environment Variables

| Variable | Purpose |
| :--- | :--- |
| `ZCODE_CLI` | Explicit path to `zcode.cjs` or the standalone `zcode` executable when outside `PATH` and standard install locations. |
| `ZCODE_ALLOWED_ROOTS` | Optional `path.delimiter`-separated allow-list of workspace roots enforced on `cwd`. |
| `ZCODE_NODE` | Node binary used to execute JS ZCode entrypoints (`.cjs`/`.js`/`.mjs`, including Desktop bundle `zcode.cjs` and `ZCODE_CLI`); defaults to `process.execPath`. |
| `ZCODE_DATA_BASE_DIR` | Overrides the home directory searched for `.zcode/v2/provider_config.json`. |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` | Explicit path override for ZCode's bundled `zcode-builtin.json` provider catalog. |
| `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | Explicit path override for the user's `provider_config.json` provider catalog. |
| `ZCODE_CODER_DATA_DIR` | Directory for persisted plugin settings (`settings.json`) when `--data-dir` is not supplied; defaults to `~/.gemini/antigravity/plugin_data/zcode-coder/`. |
| `ZCODE_MCP_DEBUG` | Set to `1` or `true` to write MCP and bridge debug logs to `stderr`. |

## macOS: GUI-Launched App Cannot Find `node`

Apps launched from Finder or Spotlight inherit a minimal `PATH` (typically `/usr/bin:/bin:/usr/sbin:/sbin`), hiding `node` installations managed by **nvm**, **fnm**, or **volta**. Fix with one of:

1. Set `"command"` in `mcp_config.json` to the absolute path printed by `which node`.
2. Symlink Node into `/usr/local/bin`: `sudo ln -sf "$(which node)" /usr/local/bin/node`.
3. Install Node via the official macOS installer or Homebrew so `node` lives in a standard `PATH` directory.

Once the MCP server itself runs under a working `node`, JS ZCode entrypoints (`zcode.cjs`) automatically reuse `process.execPath`; set `ZCODE_NODE` only if ZCode requires a separate Node binary.

## Multiple Windows & Concurrency

Each Antigravity window spawns its own `zcode-mcp-server.js` process, so active-turn tracking and the permission-loop circuit breaker are per-process while ZCode sessions on disk are shared across windows and ZCode Desktop:

- Run at most one active turn per `sessionId` across all windows.
- Within a single MCP server process, concurrent calls to an active or pending `sessionId` are rejected.
- Use separate sessions (omit `sessionId`) or `zcode_fork` on disjoint files/worktrees for parallel tasks.

## Limitations & File Rollback

ZCode modifies files directly on disk outside Antigravity's editor checkpoints:

- **Cancelling an in-flight tool call** in Antigravity sends MCP `notifications/cancelled`, which aborts the request and sends `session/stop` to ZCode, but does **not** revert files already written or created on disk.
- **Chat Undo on a completed step** rewinds conversation history only; it sends no ZCode RPC and leaves disk changes intact.
- **Reverting worker edits**: inspect both tracked and untracked changes with `git status` and `git diff`, then restore tracked files with `git restore .` (or `git checkout -- .`) and remove untracked files with `git clean -fd` (or delete specific paths).

## Development & Testing

Run the zero-dependency test suite (`test/bridge.test.js`, `test/mcp-server.test.js`, `test/models-view.test.js`):

```bash
node --test
```

### Rebuilding the Models UI Bundle

The MCP App sources live in `ui/src/models-app.js`, `ui/src/models-view.js`, and `ui/src/models-app.css`. Rebuild the single-file `ui/models-app.html` bundle using an external `NODE_PATH` containing `@modelcontextprotocol/ext-apps` plus `rolldown` or `esbuild` (build-time only; the shipped plugin has zero `node_modules`):

```bash
# macOS / Linux
NODE_PATH=/path/to/node_modules node ui/build.js
```

```powershell
# Windows PowerShell
$env:NODE_PATH = 'C:\path\to\node_modules'; node ui/build.js
```

`ui/models-app.html` is read from disk each time the **ZCode Models** view opens, so UI rebuilds take effect on reopen without restarting `zcode-coder_zcode`.
