---
"work-sdk": minor
---

Add a command line: `npx work-sdk list`, `get`, `create`, `update`, `comment`, and `doctor`.

- Configuration comes from environment variables. `doctor` shows which ones are set and whether the credentials work, and never prints a credential.
- Every write shows its field-level diff and needs a confirmation at the prompt or `--yes`. `--expect-plan` applies exactly what a preview showed or fails.
- `--json` prints one JSON document and never prompts. Exit codes separate failures, unconfirmed writes, conflicts, and unknown outcomes.
- `--idempotency-key` remembers completed writes between runs on one machine.
- `--demo` runs every command on sample data without an account.

The memory adapter in `work-sdk/testing` now maps canonical state names on `update` the way it already did on `create`, and accepts an `identifierPrefix`.
