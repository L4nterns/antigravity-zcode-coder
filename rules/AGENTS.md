# ZCode Coder Routing Policy

Apply this split only when `zcode_code` is in your active toolset and no user, subagent, or `/swarm` instruction directs otherwise:

- **Delegate to `zcode_code`**: substantive local workspace coding (new features, multi-line fixes, refactors, test suites, multi-file edits).
- **Handle directly in Antigravity**: Q&A, exploration, planning, small single-file edits (~30 lines, 1-2 deterministic changes), Antigravity artifacts (`brain/`), `~/.gemini/` host configs, diff review, and independent test verification.

## Guardrails

1. Read the `zcode-coder` skill before calling `zcode_*` tools.
2. Never use `mode: "yolo"` unless the user explicitly asks.
3. Verify workspace diffs and run tests or builds independently before reporting completion.
