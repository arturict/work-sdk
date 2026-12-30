---
"work-sdk": minor
---

Close the gaps a second review found, mostly by doing less.

- Writes no longer follow redirects. A redirected write, a 408 or 5xx with any body, and a success answer without a valid id or time have an unknown outcome.
- A comment with the same text from another account, or from before the plan, never settles an unknown key.
- An idempotency store that fails after a successful write surfaces as `WorkAmbiguousCommitError`.
- Command line: an update with nothing to change uses its `--idempotency-key` too. `GITLAB_PROJECT` takes only the path, not the numeric id.
- MCP: the summary has to match exactly, and every connection has its own memory of what was read.

For TypeScript code that implements or mocks these types, not for code that only calls them:

- `WorkClient` has three new required methods: `listComments`, `reconcileComment`, and `releaseUnknown`.
- `WorkWarning["code"]` has the new value `possible_duplicate`, and `IdempotencyAcquireResult` the new status `recorded`. An exhaustive `switch` needs a case for each.
- All additions to `WorkAdapter` and `IdempotencyStore` are optional.
