# Architecture

Work SDK separates normalized intent from provider execution.

```text
application / agent
        |
        v
  WorkClient core
  validation, diff, integrity, idempotency, concurrency
        |
        v
  WorkAdapter contract
        |
        +-- GitHub Issues REST
        +-- GitLab Issues REST v4
        +-- Linear GraphQL
        +-- Jira Cloud REST v3
        `-- Azure DevOps REST 7.1 + WIQL
```

## Safe writes

`prepareCreate`, `prepareUpdate`, and `prepareComment` return a `PreparedWorkChange`. The plan records the normalized input, field-level diff, warnings, provider, target, expected opaque revision, preparation time, and an integrity fingerprint.

`prepareComment` can compare the text with the newest comments and records the matches in the plan. This is a heuristic for callers without a stable key. It is not atomic, so it does not replace the idempotency protocol. `commit` therefore looks at a duplicate only after the store: a completed key returns its receipt.

`commit` validates that fingerprint, checks the configured idempotency store, re-reads update/comment targets, rejects revision drift, performs the adapter operation, and returns a `CommitResult` receipt.

The default conflict behavior is fail-closed. Callers must prepare again after concurrent changes.

## Revisions

Adapters expose an opaque revision string. Depending on the provider it may derive from an update timestamp, ETag, or a stable hash of relevant fields. Consumers must never parse it.

## Comments

`addLabels` and `removeLabels` exist because replacing a complete set from an old read removes labels that others added. The plan keeps the request as it was made and shows the complete set before and after. An adapter that accepts both sets `capabilities.labelChanges`; for others the client sends the complete set, calculated from the item it reads at commit.

`listComments` returns the newest comments first on every provider, because recent comments are what a caller needs to recognize a repetition. It is optional in `WorkAdapter`, so adapters written before it existed keep working, and `client.capabilities.listComments` is always set. A page may hold fewer comments than requested.

## Capability model

Provider support is explicit. Capabilities cover create, update, comments, listing comments, labels, multiple assignees, priorities, parent links, custom states, search, and concurrency guarantees. `concurrency.update` and `concurrency.comment` distinguish `atomic`, `preflight`, and `none`; the legacy `optimisticConcurrency` Boolean remains deprecated. A field that cannot be represented produces a preparation warning instead of disappearing silently.

## Idempotency

Idempotency is a core contract because not every provider offers a documented native primitive. The built-in memory store is suitable for scripts and tests. `work-sdk/file-store` shares keys between processes on one machine. Distributed systems implement the atomic `acquire → complete | abandon` protocol using a transactional database, compare-and-swap, or conditional durable write. An uncertain provider response becomes an `ambiguous` record and cannot be retried until reconciliation resolves it. `trackWrites` in `http.ts` decides what is uncertain: every mutating request of an adapter passes through it, and only a refusal of the first one releases the key.

## Package boundaries

The v0.x line publishes one zero-runtime-dependency package with stable subpath exports:

- `work-sdk` — core client, types, errors, stores
- `work-sdk/github` — GitHub Issues adapter
- `work-sdk/gitlab` — GitLab.com and GitLab Self-Managed adapter
- `work-sdk/linear` — Linear adapter
- `work-sdk/jira` — Jira Cloud adapter
- `work-sdk/azure-devops` — Azure DevOps Boards adapter
- `work-sdk/file-store` — idempotency store in files for several processes on one machine; separate because it needs `node:fs`
- `work-sdk/webhooks` — webhook verification and one event type for the five providers
- `work-sdk/testing` — fixtures and adapter testing utilities

The `work-sdk` command is a separate build in `dist/cli`. It bundles its own copy of the library code it uses, has no subpath export, and cannot add anything to the chunks the library entry points load. `work-sdk mcp` uses the official MCP TypeScript SDK, which is a development dependency bundled into a chunk that only this command loads. An optional or peer dependency would have broken `npx work-sdk mcp`, and a normal one would have been installed for every library user. The price is that a fix in the MCP SDK needs a new release of this package. `THIRD_PARTY_NOTICES.md` carries the licenses, and the build fails when a bundled package is missing there.

This gives users one installation while keeping provider code tree-shakeable and independently testable. The subpaths can become separate packages in a future major version if ecosystem scale warrants it.

## Internal layering

Inside the package, `client.ts` owns the safe-write protocol, `internal.ts` owns fingerprints and input validation, and `http.ts` owns the transport helpers shared by every REST and GraphQL adapter: abort handling, body parsing, `Retry-After` parsing, network-error wrapping, and the HTTP status to error-class mapping. Adapters layer provider-specific wording and special cases on top of that mapping (GitHub's 403 rate limits, Azure's 203 sign-in responses, Linear's GraphQL error codes) instead of re-implementing it. Only the `WorkFetch` type from that module is public API.
