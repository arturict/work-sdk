# Atomic idempotency stores

Work SDK (v0.4 and later) uses an atomic claim protocol. A durable store is not safe merely
because its values survive restarts: two workers must not both observe a
missing key and then write to the provider.

## State machine

```text
missing --acquire--> in-flight --complete--> completed
                           |
                           +--abandon(retryable)--> missing
                           |
                           `--abandon(ambiguous)--> ambiguous
                                                        |
                              resolve(receipt)--> completed
                              resolve()---------> missing
```

- `completed` returns its stored receipt with `replayed: true`.
- a different intent fingerprint returns `conflict`.
- an active claim returns `in-flight`.
- an uncertain provider outcome returns `ambiguous` until application
  reconciliation resolves it.

## Contract

```ts
interface IdempotencyStore {
  acquire(
    key: string,
    intentFingerprint: string,
  ): MaybePromise<
    | { status: "acquired"; leaseId: string }
    | { status: "completed"; result: CommitResult }
    | { status: "in-flight" }
    | { status: "ambiguous" }
    | { status: "conflict" }
  >;

  complete(
    key: string,
    leaseId: string,
    result: CommitResult,
  ): MaybePromise<void>;

  abandon(
    key: string,
    leaseId: string,
    outcome: "retryable" | "ambiguous",
  ): MaybePromise<void>;

  /** Optional. Settles an ambiguous key and returns whether it did. */
  resolve?(
    key: string,
    intentFingerprint: string,
    result?: CommitResult,
  ): MaybePromise<boolean>;
}
```

`acquire` must use one atomic database operation or transaction. Suitable
primitives include a unique insert, compare-and-swap, row lock, or conditional
put. A separate `get` followed by `set` is not sufficient.

`complete` must verify that the supplied lease is still active. `abandon` with
`retryable` deletes or releases only that lease. `abandon` with `ambiguous`
preserves the intent binding and blocks another mutation. `resolve` must change a
record only while it is ambiguous and belongs to the same intent.

## Error policy

`WorkInFlightError` is retryable after the current owner finishes or a
store-specific lease expires. Reuse the same business key.

`WorkAmbiguousCommitError` is not retryable. For a comment,
`client.reconcileComment(change, { idempotencyKey })` looks for it on the item and
settles the key when it is there. For creates and updates, look at the provider
yourself. When nothing arrived, `client.releaseUnknown(change, idempotencyKey)`
frees the key.

A failure releases the claim only when the provider certainly applied nothing:

- a check before the first mutating request failed;
- the provider refused the first mutating request with 400, 401, 403, 404, 405,
  409, 410, 412, 413, 415, 422, or 429, or with a Linear GraphQL error
  whose code stands for a refusal;
- the host could not be found or refused the connection.

Everything else is ambiguous: 408, any 5xx, a lost connection, a timeout, and an
answer the adapter cannot read. In a multi-step operation, any failure after the
first accepted request is ambiguous too, even a refusal, because a part of it was
applied. If an item was created, the error names it. Adapters report their
knowledge in `WorkError.notApplied`. A custom adapter that does not set it keeps
the old behavior, where every failed mutation is ambiguous.

## Store requirements

- namespace keys by environment and business event;
- bind one key to one intent fingerprint forever;
- encrypt or limit access to receipts if work-item content is sensitive;
- retain completed receipts for at least the provider retry window;
- record timestamps, lease owner, and reconciliation audit data;
- test two independent clients against the same store;
- test a lost response after a provider-side success.

The bundled `MemoryIdempotencyStore` implements the protocol for the clients it is
passed to, in one process. A client without an explicit store gets its own.
It is deterministic and useful for tests, CLIs, and examples, but it is not a
distributed database.
