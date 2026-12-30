---
"work-sdk": minor
---

Add `FileIdempotencyStore` in `work-sdk/file-store`: idempotency keys that several processes on one machine share and that survive a restart.

- Claims are atomic. A process that dies during a write leaves an unknown outcome, never a free key.
- The files contain hashes and ids, but no titles, texts, or credentials. They are in the subdirectory `idempotency-v1` of the system's state directory or of `WORK_SDK_STATE_DIR`, and expire after 30 days by default.
- Stores can answer `recorded` with a small `CommitReference` instead of a complete receipt. The client then reads the item again.
- The MCP server remembers comments and new items for 24 hours across sessions. The command line uses the same store for `--idempotency-key`.
