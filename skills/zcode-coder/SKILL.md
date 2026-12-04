---
name: zcode-coder
description: >-
  Playbook for delegating workspace code changes, refactors, and test fixes to ZCode via
  zcode_code, polling or stopping long turns (zcode_wait, zcode_stop), switching models
  (zcode_models), handling guarded permission denials, and inspecting or forking sessions
  (zcode_sessions, zcode_read, zcode_fork). Use before calling zcode_* MCP tools.
---

# ZCode Coder Playbook

Use this workflow when delegating coding tasks or managing sessions through the `zcode_*` MCP tools.

## Delegation & Verification

1. **Recon and scoped brief**: Inspect relevant files first, then call `zcode_code` with an existing project `cwd` (never `/`, `$HOME`, `~/.gemini`, or `brain/` artifacts) and a self-contained `prompt` covering the goal, target file paths/symbols, constraints, and verification command. Reference file paths rather than pasting full files.
2. **Model and mode defaults**: Omit `model` and `thoughtLevel` unless the user asks to use or pin one; call `zcode_models` when viewing or changing models. Keep `mode: "guarded"` (default) for edits, `"plan"` for read-only analysis, and never `"yolo"` unless explicitly requested by the user.
3. **Long turns (`status: "running"`)**: If a turn exceeds `waitSeconds` (5-150s, default 120s), it keeps running in the background. Call `zcode_wait({ sessionId })` until it finishes, or `zcode_stop({ sessionId })` to stop it (`status: "stopped"`). Never resend the prompt via `zcode_code` to finish a running turn. If `zcode_wait` reports no active turn after a delay (finished results stay cached for 5 minutes), inspect the session with `zcode_read({ sessionId })` and check Git.
4. **Headless warnings and denials**:
   - ZCode runs headless without interactive prompts: worker `requestUserInput` questions are auto-declined and surfaced under `Warnings`. Resolve the ambiguity yourself (or ask the user in Antigravity) and follow up on the same `sessionId`.
   - Under `guarded`, risky escalations are denied fail-closed under `Denied permission escalations` (three denials in one turn stop the turn with `status: "permission_loop"`). Narrow the brief to stay within the workspace, run a safe host check yourself, or ask the user before escalating.
5. **Tiered diff and test review**: Tool output is capped at 16,000 characters, so disk state is authoritative. Run `git status --short` and `git diff --stat` as separate commands (avoid POSIX-only shell chaining so Windows PowerShell 5.1 works cleanly), inspect key modified and untracked files, and run tests or builds independently. Reuse `sessionId` for targeted follow-up fixes.
6. **Parallelism**: Never run concurrent calls on the same `sessionId`. For parallel subtasks, omit `sessionId` on disjoint file sets or isolate work in separate `git worktree` directories.

## On-Demand Reference

Read [references/models-and-sessions.md](./references/models-and-sessions.md) when switching or debugging models, recovering from `permission_loop` or turn watchdogs, or inspecting and forking sessions.
