# Changelog

## 0.7.0 — 2026-12-30

- Added a command line: `npx work-sdk` with `list`, `get`, `comments`, `create`,
  `update`, `comment`, and `doctor`. Every write shows its diff first and needs a
  confirmation. `--demo` works without an account.
- Added an MCP server: `npx work-sdk mcp`. The agent prepares a change, and only
  `commit` writes it.
- Added an agent skill: `npx skills add arturict/work-sdk`.
- Added `work-sdk/webhooks`, which verifies requests from all five providers and
  returns one typed event.
- Added `listComments`, `prepareComment` with `checkDuplicates`,
  `reconcileComment`, `releaseUnknown`, `addLabels`, and `removeLabels`.
- Added `FileIdempotencyStore` in `work-sdk/file-store`, for keys that several
  processes on one machine share.
- Changed refused writes: when the provider certainly applied nothing, `commit`
  throws the original error and the idempotency key stays free.
- Changed writes to follow no redirects, deleted items (410) to raise
  `WorkNotFoundError`, and the text of several error messages.
- Checked every adapter against the current provider API documentation.
- `WorkClient` has three new required methods, `WorkWarning["code"]` and
  `IdempotencyAcquireResult` have one new value each. Only code that implements,
  mocks, or exhaustively switches over these types needs a change.
- Rewrote the README around a sample that runs without an account.
- Tested with real writes only on GitHub. GitLab, Linear, Jira, and Azure DevOps
  are tested against simulated answers.
- Expanded the suite to 598 tests.

## 0.6.0 — 2026-09-08

- Audited every provider endpoint, the client contract, and the repository
  structure; the fixes below keep the public API and error taxonomy unchanged.
- Fixed ordinary GitHub 403 permission failures being reported as
  `WorkRateLimitError`. GitHub attaches `x-ratelimit-reset` to most responses,
  so only HTTP 429, an exhausted quota (`x-ratelimit-remaining: 0`), or an
  explicit `Retry-After` now counts as a rate limit.
- Fixed `retryAfterMs` being `0` instead of `undefined` when Jira, Linear, or
  Azure DevOps rate-limit responses carry no retry hint; Linear and Azure now
  also honor the standard `Retry-After` header.
- Fixed GitLab `list({ assignee })` to accept the numeric `WorkUser.id`
  (`assignee_id`) while still accepting usernames.
- Enforced Azure DevOps project boundaries: items outside the configured
  project are rejected with `WorkAuthorizationError` on read, update, and
  comment, and updates test `System.TeamProject` atomically (#9).
- Treated explicitly `undefined` input fields as absent in `prepareCreate` and
  `prepareUpdate`, so they no longer produce phantom diff entries, and rejected
  non-string ids and titles with `WorkValidationError` instead of a `TypeError`.
- Consolidated the five duplicated adapter transport helpers into one internal
  HTTP layer and removed the unused `requestJson`; messages, codes, and
  statuses are unchanged.
- Hardened the tag-triggered publish workflow: the tag must match the package
  version and be reachable from `main`.
- Added baseline security headers to the documentation site and corrected the
  docs for the GitLab assignee filter, Azure project scoping, undefined-field
  handling, and retry hints.
- Expanded the suite to 211 tests.

## 0.5.0 — 2026-07-24

- Return action-specific commit receipts: `commit()` narrows its result type to
  the prepared action (`CommitResultFor`), and replay receipts are validated
  against the prepared action before being returned.
- Added compile-time API contract tests and a release gate that runs
  package-lint and tarball smoke checks before publishing.

## 0.4.0 — 2026-07-24

- Replaced the distributed-idempotency `get`/`set` recipe with an atomic
  `acquire`/`complete`/`abandon` contract that prevents two workers from
  claiming the same intent.
- Added `WorkInFlightError` and `WorkAmbiguousCommitError`; uncertain provider
  outcomes now block blind retries and require reconciliation.
- Added action-specific `atomic`, `preflight`, and `none` concurrency
  guarantees while retaining the old Boolean as deprecated compatibility data.
- Made prepared changes discriminated by action and exported `WorkFetch` plus
  `WorkErrorOptions`.
- Fixed writable GitHub assignee references and exact normalized state
  filtering across GitHub, GitLab, Linear, and Jira.
- Rejected unsafe GitLab closed-state creates, ambiguous Jira transitions, and
  ambiguous Azure canonical state writes without an explicit inverse map.
- Validated Linear and Jira authentication configuration eagerly, made Linear
  create capability reflect `teamId`, and added localized Jira priority maps.
- Expanded the suite to 185 tests, including independent-client idempotency,
  ambiguous outcomes, state exactness, workflow ambiguity, and inverse state
  mapping.
- Reworked the safety, client, error, Azure, testing, machine-readable, and
  landing-page documentation to describe real guarantees instead of
  overpromising exactly-once behavior.

## 0.3.1 — 2026-07-24

- Improved package discovery and evaluation with issue-tracker search metadata,
  a credential-free safe-write example, a provider comparison, and clearer
  guidance on when to use Work SDK.

## 0.3.0 — 2026-07-24

- Added a GitLab.com and GitLab Self-Managed adapter with private-token and OAuth auth, search, pagination, Markdown notes, guarded labels, explicit issue-type maps, readback verification, and optimistic revision checks.
- Hardened idempotency keys by binding them to normalized intent and failing closed on collisions or legacy unbound receipts.
- Made semantic no-op updates skip provider mutations and reject unknown runtime actions before dispatch.
- Expanded the SDK suite to 172 tests, strengthened adapter snapshot isolation and comment conflict coverage, and added clean-build example tests to CI.
- Added a full GitLab guide, GitLab-enabled fake-credential examples, SVGL GitLab branding, structured data, canonical/OpenGraph/Twitter metadata, manifest and machine-readable discovery improvements.
- Updated Next.js, Sharp, and PostCSS to patched versions; the dependency audit reports no known vulnerabilities.

## 0.2.0 — 2026-07-12

- Added a first-class Azure DevOps adapter with Entra and PAT authentication.
- Added WIQL search, opaque pagination, batch hydration, Markdown comments, priority mapping, custom-process state/type maps, parent relations, and native JSON Patch revision checks.
- Added the `work-sdk/azure-devops` ESM, CommonJS, and TypeScript subpath export.
- Expanded the documentation into guided getting-started, concepts, provider, reference, agent-integration, and testing sections.
- Added Azure DevOps to the marketing workbench, provider comparison, machine-readable docs, sitemap, and SVGL-sourced brand assets.

## 0.1.0 — 2026-07-12

- Initial public release.
- Added a provider-neutral, agent-safe `prepare → inspect → commit` workflow.
- Added GitHub Issues, Linear, and Jira Cloud adapters.
- Added idempotency, stale-write protection, normalized errors, capability discovery, and deterministic testing utilities.
