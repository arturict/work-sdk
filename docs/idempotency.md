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
- `recorded` means completed as well, for stores that keep only ids. The client
  reads the item again and builds the receipt.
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
    | { status: "recorded"; reference: CommitReference }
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
`client.reconcileComment(change, { idempotencyKey })` looks for it on the item. It
settles the key only when all of this is true:

- the text is the same, including spaces and indentation. Only line endings and
  newlines at the end may differ;
- the same account posted it. The adapter names that account in `currentUserId`;
- the plan was prepared with `checkDuplicates` and does not list the comment;
- the comment is newer than the last change of the item that the plan knows. Both times
  come from the provider;
- the comment is not older than the plan. Here the clocks of the provider and of this
  machine are compared. If this machine is ahead, a comment that did arrive can look too
  old and has to be checked by hand.

In every other case it returns the comments with the same text as `candidates` and
changes nothing. It cannot tell apart two processes that post the same text with the same
account at the same time. For creates and updates, look at the provider
yourself. When nothing arrived, `client.releaseUnknown(change, idempotencyKey)`
frees the key.

A failure releases the claim only when the provider certainly applied nothing:

- a check before the first mutating request failed;
- the provider refused the first mutating request with 400, 401, 403, 404, 405,
  409, 410, 412, 413, 415, 422, or 429, or with a Linear GraphQL error
  whose code stands for a refusal;
- the host could not be found or refused the connection.

Everything else is ambiguous: 408, any 5xx, a lost connection, a timeout, a redirect,
and an answer the adapter cannot read or that has no valid id and time. A status of
408 or 5xx counts more than an error code in the body. Writes never follow a redirect,
because `fetch` would turn some of them into reads and send others twice. In a multi-step operation, any failure after the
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

## The file store

`FileIdempotencyStore` from `work-sdk/file-store` serves several processes on one
machine. The command line and the MCP server use it.

A claim is one file, and what became of it is a second one. No file is ever changed.
Each is written completely under a temporary name, flushed, and then linked to its
final name, which fails if that name exists. So exactly one process gets a claim,
and exactly one settles it. A released or expired claim is not deleted. The next one
gets a new round number, so a slow process can never remove a claim that is not its
own.

- A crash leaves a claim without a result. It becomes ambiguous when the process is
  gone, or after 15 minutes if that cannot be checked. It never becomes free by itself
  before it expires.
- Everything is in the subdirectory `idempotency-v1`, which a marker file identifies as
  belonging to the store. Records sit in one directory for every 30 days. A key is
  searched in the current and the previous one. In older ones the store deletes its own
  records, once per process and only when it is used. Other files stay.
- A record that cannot be read counts as ambiguous. `releaseUnknown`, or
  `--retry-unknown` on the command line, clears it after somebody looked.
- File systems without hard links use an exclusive create instead. There, a crash in the
  middle of a write can leave half a file, which counts as ambiguous until it expires.
- The clock of the machine has to be right. If it jumps ahead by more than the expiry,
  keys are forgotten early, and a jump of 60 days can delete them.
- A write that takes longer than `expiresAfterMs` loses its claim, and a second process
  can send as well. Do not set it to less than the longest write can take.
- If the state directory is a symbolic link, the store follows it.
- Network file systems are not supported.
