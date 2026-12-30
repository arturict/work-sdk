# work-sdk

## 0.7.0

### Minor Changes

- 98ff665: Add a command line: `npx work-sdk list`, `get`, `create`, `update`, `comment`, and `doctor`.
  
  - Configuration comes from environment variables. `doctor` shows which ones are set and whether the credentials work, and never prints a credential.
  - Every write shows its field-level diff and needs a confirmation at the prompt or `--yes`. `--expect-plan` applies exactly what a preview showed or fails.
  - `--json` prints one JSON document and never prompts. Exit codes separate failures, unconfirmed writes, conflicts, and unknown outcomes.
  - `--idempotency-key` remembers completed writes between runs on one machine.
  - `--demo` runs every command on sample data without an account.
  
  The memory adapter in `work-sdk/testing` now maps canonical state names on `update` the way it already did on `create`, and accepts an `identifierPrefix`.
- 717c078: Tell a refusal apart from an unknown outcome.
  
  - When the provider certainly applied nothing, `commit` now throws the original error, for example `WorkAuthorizationError`, and the idempotency key stays free. Until now every failed write became `WorkAmbiguousCommitError` and blocked its key. Lost answers, 408, 5xx, and partly finished operations stay ambiguous.
  - `WorkError.notApplied` says so for direct adapter calls. Custom adapters can set it; without it nothing changes for them.
  - `work.reconcileComment(change, { idempotencyKey })` looks for a comment with an unknown outcome. It settles the key when the same account posted exactly this text and certainly after a plan that was prepared with `checkDuplicates`, and otherwise returns the `candidates`. `work.releaseUnknown(change, key)` frees a key after a manual check. Stores can implement the new optional method `resolve`.
  - A comment that was posted returns its receipt even if the item cannot be read again afterwards.
  - Jira: an impossible state is refused before the other fields are written. A created item whose state could not be set is named in the error, also on GitHub.
  - The command line and the MCP server look for a comment by themselves after a lost answer. `--retry-unknown` sends again after a manual check.
- 6711707: Add `FileIdempotencyStore` in `work-sdk/file-store`: idempotency keys that several processes on one machine share and that survive a restart.
  
  - Claims are atomic. A process that dies during a write leaves an unknown outcome, never a free key.
  - The files contain hashes and ids, but no titles, texts, or credentials. They are in the subdirectory `idempotency-v1` of the system's state directory or of `WORK_SDK_STATE_DIR`, and expire after 30 days by default.
  - Stores can answer `recorded` with a small `CommitReference` instead of a complete receipt. The client then reads the item again.
  - The MCP server remembers comments and new items for 24 hours across sessions. The command line uses the same store for `--idempotency-key`.
- 8d46581: Read comments, and recognize a comment that is already there.
  
  - `work.listComments(id, { limit, cursor })` returns comments newest first for all five providers. `capabilities.listComments` is new, and custom adapters without the method keep working.
  - `prepareComment(id, input, { checkDuplicates: true })` compares the text with about the last 100 comments. A match appears in `change.duplicates` and as the warning `possible_duplicate`, which `commit` only accepts with `acceptWarnings: true`.
  - Command line: `work-sdk comments <id>`. `work-sdk comment` stops with exit code 3 when the same comment exists.
  - MCP: the tool `list_comments`. `prepare_comment` returns the existing comment instead of a plan.
  - The memory adapter stores comments under the id of the item, also when they were added by its identifier.
- bf61312: Say more precisely what went wrong, after a test against a real GitHub repository.
  
  - A refused request (400 or 422) names the reason of the provider in its message, for example `Validation Failed; assignees invalid`.
  - A deleted item (410) is a `WorkNotFoundError` instead of a general `WorkError`.
  - The message of a conflict is a sentence. The two revisions are in `details`.
  - The command line and the MCP server give fitting advice when a key belongs to other content, and after a new item with an unknown outcome.
  - MCP: the agent is told to finish one plan before it prepares the next one for the same item, and that a comment sent today may have been deleted since.
- c59c89d: Add an MCP server: `npx work-sdk mcp` serves `list`, `get`, `prepare_create`, `prepare_update`, `prepare_comment`, and `commit` over stdio.
  
  - The prepare tools return the field-level diff and a plan and write nothing. `commit` accepts only a plan prepared in the same session, together with its summary, so the approval prompt of the host shows what is about to be written.
  - An update is refused when the item changed after the agent last read it, or after the plan was prepared.
  - The same comment or new item is not sent twice in one session, and an unknown outcome blocks a repetition.
  - `--read-only` offers only `list` and `get`. Fields the configured provider cannot represent are not offered at all.
  - The library itself still has no runtime dependencies. The official MCP SDK is bundled into the command only.
- 0217f52: Check every adapter against the current provider API documentation and fix what was outdated or wrong. The public API and error taxonomy stay compatible.
  
  - Azure DevOps: `list` reads the documented `{ count, value }` batch response instead of failing on it, and skips items deleted between query and hydration. Tags match case-insensitively, and links point to the Azure DevOps Server host when no HTML link is returned.
  - Jira: `list` without filters sends bounded JQL, which the search endpoint requires. Blank lines, mentions, emoji, and links survive description reads. The new optional `siteUrl` option provides correct issue links when `baseUrl` is the `api.atlassian.com` gateway.
  - Linear: the `duplicate` state type maps to `canceled`, labels and states resolve in the team of the issue, missing issues raise `WorkNotFoundError`, and `retryAfterMs` honors `Retry-After` and the exhausted quota window.
  - GitHub: requests to api.github.com use REST API version `2026-03-10`; other hosts keep `2022-11-28`. Issues closed as duplicates map to `canceled`, transferred issues are rejected instead of being written in another repository, a dropped issue type fails verification, and logins and labels match case-insensitively.
  - GitLab: a comment whose quick actions were executed instead of stored is reported as a failure.
  - Reordering labels or assignees no longer counts as a change in `prepareUpdate`.
  - CommonJS: all entry points share one set of error classes, so `instanceof WorkError` and its subclasses work for errors thrown by adapters.
- 2134918: Bind every commit to the content that was reviewed, and refuse more unsafe writes before they reach the provider.
  
  - `commit` and `prepareComment` copy their input at once. Changing a plan while it is being committed no longer changes what is written.
  - GitLab: a comment or description with a line that starts with a quick action such as `/close` is refused before anything is sent. Until now it was reported after GitLab had run it.
  - GitHub: an unknown state is refused before the issue is created.
  - A successful answer without the expected fields is an error instead of a receipt with the id `"undefined"`.
  - Command line: `--expect-plan` applies exactly the previewed content. Idempotency keys include the API host and ignore the casing of repository names.
  - MCP: the summary for the approval prompt contains the new content, and an update needs a `get` of that item first.
  - Configured credentials are removed from JSON output even when they contain characters that JSON escapes, and content that contains one is not sent.
  - Webhooks: a malformed payload throws `WorkValidationError` instead of a native error.
- 3a77193: Close the gaps a second review found, mostly by doing less.
  
  - Writes no longer follow redirects. A redirected write, a 408 or 5xx with any body, and a success answer without a valid id or time have an unknown outcome.
  - A comment with the same text from another account, or from before the plan, never settles an unknown key.
  - An idempotency store that fails after a successful write surfaces as `WorkAmbiguousCommitError`.
  - Command line: an update with nothing to change uses its `--idempotency-key` too. `GITLAB_PROJECT` takes only the path, not the numeric id.
  - MCP: the summary has to match exactly, and every connection has its own memory of what was read.
  
  For TypeScript code that implements or mocks these types, not for code that only calls them:
  
  - `WorkClient` has three new required methods: `listComments`, `reconcileComment`, and `releaseUnknown`.
  - `WorkWarning["code"]` has the new value `possible_duplicate`, and `IdempotencyAcquireResult` the new status `recorded`. An exhaustive `switch` needs a case for each.
  - All additions to `WorkAdapter` and `IdempotencyStore` are optional.
- 9dd89f5: Add and remove single labels without replacing the whole set.
  
  - `prepareUpdate(id, { addLabels, removeLabels })` works with all five providers. The diff shows the complete set before and after. GitHub, GitLab, Jira, and Linear receive only the difference. Azure DevOps receives the complete set together with a check of the revision.
  - Command line: `work-sdk update <id> --add-label <name> --remove-label <name>`.
  - MCP: `add_labels` and `remove_labels` in `prepare_update`.
  - `capabilities.labelChanges` is new and optional. Custom adapters without it receive the complete set in `labels`, as before.
- de9e750: Add `work-sdk/webhooks`: verify webhooks from GitHub, GitLab, Linear, Jira Cloud, and Azure DevOps and read issue and comment events in one typed shape.
  
  - `receiveWebhook` verifies and normalizes, `verifyWebhook` only verifies, and `parseUnverifiedWebhook` only normalizes.
  - Signatures and shared credentials are compared in constant time. Linear requests and GitLab requests with a signing token are also rejected when their signed timestamp is too old.
  - `event.verification` states what was proven. Azure DevOps and the GitLab secret token sign nothing, and GitHub and Jira do not sign a time.
  - An empty secret is a configuration error and never accepts a request.

### Patch Changes

- 2217065: Add an agent skill in the Agent Skills format: `npx skills add arturict/work-sdk`. It teaches an agent to configure Work SDK, preview a change, and apply exactly that change through the command line, the MCP server, or the library.
- Rewrite the README: a sample that runs without an account, then the command line, the MCP server, and the agent skill, with the safety model and its limits further down.

## 0.6.0

### Minor Changes

- Audit release. Fix ordinary GitHub 403 permission failures being classified as rate limits, report `retryAfterMs` as `undefined` instead of `0` when Jira, Linear, or Azure DevOps send no retry hint, accept numeric GitLab user IDs in `list({ assignee })`, enforce Azure DevOps project boundaries on read, update, and comment, treat explicitly undefined input fields as absent when preparing changes, and consolidate the adapter transport helpers into one internal HTTP layer with unchanged error codes and messages.

## 0.5.0

### Minor Changes

- Return action-specific commit receipts, validate replay receipts against prepared actions, add compile-time API contract tests, and run package-lint and tarball smoke checks as part of the release gate.

## 0.4.0

### Minor Changes

- Replace the non-atomic idempotency `get`/`set` contract with an atomic
  `acquire`/`complete`/`abandon` protocol, add explicit in-flight and ambiguous
  commit errors, and expose action-specific concurrency guarantees.

  Make prepared changes discriminated by action, export public fetch and error
  option types, preserve writable GitHub assignee references, enforce exact
  normalized state filters, reject unsafe GitLab create-state writes, require
  explicit Azure inverse state mappings when canonical writes are ambiguous, and
  fail closed on ambiguous Jira transitions.

  Validate Linear and Jira authentication configuration eagerly, make Linear
  create capability reflect `teamId`, and support localized Jira priority
  names.

## 0.3.1

### Patch Changes

- Improve package discovery and evaluation with issue-tracker search metadata, a credential-free safe-write example, a provider comparison, and clearer guidance on when to use Work SDK.

## 0.3.0

### Minor Changes

- Add a GitLab.com and GitLab Self-Managed adapter with guarded labels, explicit auth and issue-type mapping, search, comments, pagination, readback verification, and optimistic revision checks.

  Harden the core client so no-op updates never mutate provider state, idempotency keys are bound to one normalized intent, and invalid runtime actions fail closed.
