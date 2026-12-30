import type { WorkClient } from "../client.js";
import { WorkAmbiguousCommitError } from "../errors.js";
import type { CommitResult, PreparedWorkChange } from "../types.js";

export interface CommitRequest {
  idempotencyKey?: string | undefined;
  acceptWarnings?: boolean;
  /** Sends again although an earlier attempt with this key may have arrived. Only a person can decide that. */
  retryUnknown?: boolean;
  /** Fresh options for each provider call, because the timeout of the failed one may be used up. */
  call(): { signal: AbortSignal };
}

export interface Committed {
  result: CommitResult;
  /** Set when the provider's answer was lost and the comment was found on the item instead. */
  recovered: boolean;
}

/** Commits a plan. When the outcome of a comment is unknown, it looks for the comment before it gives up. */
export async function commitOrReconcile(client: WorkClient, change: PreparedWorkChange, request: CommitRequest): Promise<Committed> {
  const { idempotencyKey, acceptWarnings = false } = request;
  const key = idempotencyKey === undefined ? {} : { idempotencyKey };
  const commit = async (): Promise<Committed> => ({ result: await client.commit(change, { ...key, acceptWarnings, ...request.call() }), recovered: false });
  try {
    return await commit();
  } catch (error) {
    if (!(error instanceof WorkAmbiguousCommitError)) throw error;
    const details = error.details as { earlierAttempt?: boolean } | undefined;
    let unknown = error;
    if (change.action === "comment") {
      const found = await client.reconcileComment(change, { ...key, ...request.call() }).catch(() => undefined);
      if (found?.status === "applied") return { result: { ...found.result, replayed: details?.earlierAttempt === true }, recovered: true };
      if (found?.status === "unknown") {
        unknown = new WorkAmbiguousCommitError(error.message, { provider: change.provider, cause: error.cause, details: { ...details, candidates: found.candidates } });
      }
    }
    if (!details?.earlierAttempt || idempotencyKey === undefined) throw unknown;
    // An update whose values are all there has nothing left to send, whoever set them.
    const isDone = change.action === "update" && !change.changes.length;
    if (!isDone && !request.retryUnknown) throw unknown;
    await client.releaseUnknown(change, idempotencyKey);
    return commit();
  }
}
