# Models, Permissions & Sessions Reference

Read this reference when switching or debugging models, handling `permission_loop` or turn watchdogs, or managing and forking ZCode sessions.

## Model Discovery & Selection

ZCode supports built-in and custom model providers. Always inspect the live catalog rather than assuming provider names or reasoning levels.

- `zcode_models({ action: "list" })` (default; accepts no `model` or `thoughtLevel` arguments) queries ZCode's live runtime catalog (`providerId/modelId` keys, context windows, and advertised `reasoningLevels`). When the live runtime is unreachable, it falls back to merging `zcode-builtin.json` and `provider_config.json` on disk (filtering out disabled or unentitled entries, with personal rules taking precedence).
- `zcode_models({ action: "select", model: "providerId/modelId", thoughtLevel?: "..." })` validates the model against the catalog (accepting `"providerId/modelId"` or an unambiguous `"modelId"`) and persists it in `settings.json` as the plugin default. `thoughtLevel` is optional and checked against the model's advertised `reasoningLevels`. If the catalog lists no levels for that model, selection succeeds with an unverified-level warning, and subsequent live `zcode_code` runs validate the saved level against ZCode's runtime.
- `zcode_models({ action: "clear" })` deletes the saved plugin selection so new sessions revert to ZCode's local default.

Users can also view and change the saved default in the **ZCode Models** MCP App (`ui://zcode-coder/models.html`), accessible from Antigravity's side-pane `+` menu, left sidebar, or when `zcode_models` runs in chat.

### Precedence & Reused-Session Semantics

Per-turn model precedence (highest first):

1. Explicit `model` (and `thoughtLevel`) passed to `zcode_code`.
2. Saved plugin selection from **ZCode Models** or `zcode_models` `select`.
3. ZCode's own local default model when no plugin selection is saved.

ZCode's `session/setModel` and `session/setThoughtLevel` RPCs are session-scoped:

- **Plugin selection saved**: a per-call `model` or `thoughtLevel` overrides only that turn; the next turn on that session without per-call overrides re-applies the saved plugin model and reasoning level.
- **No plugin selection saved**: a per-call `model` or `thoughtLevel` updates the reused session and stays on that session until changed again, while new sessions continue using ZCode's default.
- **No cross-model level inheritance**: passing an explicit `model` on `zcode_code` never inherits the plugin's saved `thoughtLevel`. Pass `thoughtLevel` explicitly for that model or omit it to use the model's default.

`thoughtLevel` values vary by provider and model (for example `low` / `high` / `max` or `disabled` / `enabled`). Read them from `zcode_models` `list` instead of guessing.

## Guarded Denials, Headless Input & Watchdogs

- **Permission denials and `permission_loop`**: Under `guarded`, normal workspace edits and commands run automatically while escalated actions are denied fail-closed and listed in `Denied permission escalations`. Three denials in a single turn trip the circuit breaker (`session/stop`, `status: "permission_loop"`). Inspect the exact denied tool and target, narrow the brief so work stays inside `cwd` (or run a safe read-only check directly), and ask the user before switching to `mode: "yolo"`.
- **Headless user-input requests**: ZCode runs without an interactive terminal UI, so worker `interaction/requestUserInput` prompts are auto-declined (`{ action: "decline" }`) and logged in `Warnings` with the question and options summary. Clarify the requirement in a follow-up `zcode_code` turn on the same `sessionId`, asking the user first if a product decision is needed.
- **Turn watchdogs and result cache**: Active turns automatically send `session/stop` and fail after 10 minutes of inactivity (`TURN_IDLE_TIMEOUT_MS`) or 30 minutes total duration (`TURN_MAX_DURATION_MS`). When a background turn finishes between `zcode_wait` calls, its final result stays cached in memory for 5 minutes (`FINISHED_TURN_TTL_MS`). If `zcode_wait` reports no active turn after the cache expires (or after a server restart), call `zcode_read({ sessionId })` and check `git status` / `git diff`.

## Session Management & Concurrency

- Pass the returned `sessionId` back to `zcode_code` for multi-turn iteration on the same task. Omit `sessionId` when starting unrelated work or when `zcode_read` shows `contextUsed` approaching `contextWindow`.
- Concurrent operations on the same `sessionId` (`zcode_code` or `zcode_fork` while a turn is active or pending) are rejected. Use separate sessions or `zcode_fork` on idle sessions for parallel explorations.
- `zcode_sessions({ cwd?, limit? })`: lists recent sessions shared with ZCode Desktop (`limit` 1-50, default 15). When provided, `cwd` must be an absolute path (and inside `ZCODE_ALLOWED_ROOTS` when configured).
- `zcode_read({ sessionId, cwd?, messageLimit? })`: inspects session status, mode, workspace path, turn count, context usage, and recent messages (`messageLimit` 1-50, default 15).
- `zcode_fork({ sessionId, messageId?, checkpointId? })`: creates a branched session from the latest checkpoint (default), a specific `messageId`, or a specific `checkpointId`. `messageId` and `checkpointId` are mutually exclusive; passing both is rejected.
