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
    const earlierAttempt = (error.details as { earlierAttempt?: boolean } | undefined)?.earlierAttempt === true;
    if (change.action === "comment") {
      // This plan is newer than an earlier attempt, so it already lists that comment as a duplicate. Whoever accepted
      // the duplicate wants another comment and must not get the old one as a receipt.
      const found = await client.reconcileComment(change, { ...key, includeExisting: earlierAttempt && !acceptWarnings, ...request.call() })
        .catch(() => undefined);
      if (found?.status === "applied") return { result: { ...found.result, replayed: earlierAttempt }, recovered: true };
    }
    if (!earlierAttempt || idempotencyKey === undefined || !request.retryUnknown) throw error;
    await client.releaseUnknown(change, idempotencyKey);
    return commit();
  }
}
