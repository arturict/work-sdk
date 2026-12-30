---
"work-sdk": minor
---

Tell a refusal apart from an unknown outcome.

- When the provider certainly applied nothing, `commit` now throws the original error, for example `WorkAuthorizationError`, and the idempotency key stays free. Until now every failed write became `WorkAmbiguousCommitError` and blocked its key. Lost answers, 408, 5xx, and partly finished operations stay ambiguous.
- `WorkError.notApplied` says so for direct adapter calls. Custom adapters can set it; without it nothing changes for them.
- `work.reconcileComment(change, { idempotencyKey })` looks for a comment with an unknown outcome. It settles the key when the same account posted exactly this text and certainly after a plan that was prepared with `checkDuplicates`, and otherwise returns the `candidates`. `work.releaseUnknown(change, key)` frees a key after a manual check. Stores can implement the new optional method `resolve`.
- A comment that was posted returns its receipt even if the item cannot be read again afterwards.
- Jira: an impossible state is refused before the other fields are written. A created item whose state could not be set is named in the error, also on GitHub.
- The command line and the MCP server look for a comment by themselves after a lost answer. `--retry-unknown` sends again after a manual check.
