import {
  WorkAmbiguousCommitError,
  WorkConflictError,
  WorkInFlightError,
  WorkUnsupportedError,
  WorkValidationError,
} from "./errors.js";
import { throwIfAborted } from "./http.js";
import {
  assertLabelChanges, assertLimit, assertNonEmpty, changeId, fingerprint, labelChanges, sameComment, stableStringify, withAllLabels, withoutUndefined,
} from "./internal.js";
import { MemoryIdempotencyStore } from "./store.js";
import type {
  AddCommentInput,
  CommentCommitResult,
  CommitOptions,
  CommitReference,
  CommitResult,
  CommitResultFor,
  CreateWorkItemInput,
  ListCommentsInput,
  ListWorkItemsInput,
  PrepareCommentOptions,
  PreparedWorkChange,
  PreparedCommentWorkChange,
  PreparedCreateWorkChange,
  PreparedUpdateWorkChange,
  ReconcileOptions,
  ReconcileResult,
  UpdateWorkItemInput,
  WorkAdapter,
  WorkCapabilities,
  WorkChangeField,
  WorkClientOptions,
  WorkComment,
  WorkItem,
  WorkPage,
  WorkProvider,
  WorkWarning,
} from "./types.js";

export interface WorkClient {
  readonly provider: WorkProvider;
  readonly capabilities: WorkCapabilities;
  list(input?: ListWorkItemsInput, options?: { signal?: AbortSignal }): Promise<WorkPage<WorkItem>>;
  get(id: string, options?: { signal?: AbortSignal }): Promise<WorkItem>;
  /** Lists the comments of an item, newest first. Check `capabilities.listComments` for custom adapters. */
  listComments(id: string, input?: ListCommentsInput, options?: { signal?: AbortSignal }): Promise<WorkPage<WorkComment>>;
  prepareCreate(input: CreateWorkItemInput): Promise<PreparedCreateWorkChange>;
  prepareUpdate(id: string, input: UpdateWorkItemInput, options?: { signal?: AbortSignal }): Promise<PreparedUpdateWorkChange>;
  prepareComment(id: string, input: AddCommentInput, options?: PrepareCommentOptions): Promise<PreparedCommentWorkChange>;
  commit<TChange extends PreparedWorkChange>(
    change: TChange,
    options?: CommitOptions,
  ): Promise<CommitResultFor<TChange>>;
  /**
   * Looks for the comment of a commit that ended in `WorkAmbiguousCommitError`. Writes nothing to the provider.
   */
  reconcileComment(change: PreparedCommentWorkChange, options?: ReconcileOptions): Promise<ReconcileResult>;
  /**
   * Frees a key whose outcome is unknown, so that the same commit sends again. Call it only after somebody looked
   * at the provider and the write is not there. Returns false if the key was not blocked by this change.
   */
  releaseUnknown(change: PreparedWorkChange, idempotencyKey: string): Promise<boolean>;
}

function intentFingerprint(change: PreparedWorkChange): string {
  return fingerprint({
    action: change.action,
    input: change.input,
    provider: change.provider,
    targetId: change.targetId,
  });
}

function replayResult<TChange extends PreparedWorkChange>(
  result: CommitResult,
): CommitResultFor<TChange> {
  return { ...result, replayed: true } as CommitResultFor<TChange>;
}

/** Labels and assignees are unordered on every provider, so reordering them is not a change. */
function comparable(field: string, value: unknown): unknown {
  return (field === "labels" || field === "assigneeIds") && Array.isArray(value) ? [...value].sort() : value;
}

const labelNames = (item: WorkItem): string[] => item.labels.map((label) => label.name);

/**
 * What the adapter has to send. The plan keeps the labels as they were requested, so that a repeated request with
 * the same key is recognized although the item has the label by then.
 */
function effectiveUpdate(adapter: WorkAdapter, current: WorkItem, input: UpdateWorkItemInput): UpdateWorkItemInput {
  const { labelChanges: native } = adapter.capabilities;
  if (!native) return withAllLabels(input, labelNames(current), false);
  const { addLabels: _add, removeLabels: _remove, ...rest } = input;
  const { add, remove } = labelChanges(labelNames(current), input, native.ignoreCase);
  return { ...rest, ...(add.length ? { addLabels: add } : {}), ...(remove.length ? { removeLabels: remove } : {}) };
}

function changesForUpdate(current: WorkItem, requested: UpdateWorkItemInput, ignoreCase: boolean): WorkChangeField[] {
  const input: UpdateWorkItemInput = withAllLabels(requested, labelNames(current), ignoreCase);
  const fields: Array<[keyof UpdateWorkItemInput, unknown]> = [
    ["title", current.title],
    ["description", current.description],
    ["state", current.stateName],
    ["priority", current.priority],
    ["assigneeIds", current.assignees.map((user) => user.id)],
    ["labels", labelNames(current)],
    ["parentId", current.parentId],
  ];
  return fields
    .filter(([field]) => Object.hasOwn(input, field))
    .map(([field, before]) => ({ field, before, after: input[field] }))
    .filter((change) => stableStringify(comparable(change.field, change.before)) !== stableStringify(comparable(change.field, change.after)));
}

function warningsFor(adapter: WorkAdapter, input: CreateWorkItemInput | UpdateWorkItemInput): WorkWarning[] {
  const warnings: WorkWarning[] = [];
  const unsupported = (field: string, capability: keyof WorkCapabilities): void => {
    if (Object.hasOwn(input, field) && !adapter.capabilities[capability]) {
      warnings.push({
        code: "unsupported_field",
        field,
        message: `${adapter.provider} does not support ${field}`,
      });
    }
  };
  unsupported("labels", "labels");
  if (("addLabels" in input || "removeLabels" in input) && !adapter.capabilities.labels) {
    warnings.push({ code: "unsupported_field", field: "labels", message: `${adapter.provider} does not support labels` });
  }
  unsupported("priority", "priorities");
  unsupported("parentId", "parentLinks");
  unsupported("state", "states");
  if (input.assigneeIds && input.assigneeIds.length > 1 && !adapter.capabilities.multipleAssignees) {
    warnings.push({
      code: "provider_limitation",
      field: "assigneeIds",
      message: `${adapter.provider} supports only one assignee for this item`,
    });
  }
  return warnings;
}

const RECENT_COMMENTS = 100;

/** Reads at most two pages: GitHub's newest page can hold a single comment, and the one before it is full. */
async function identicalComments(
  list: (input: ListCommentsInput) => Promise<WorkPage<WorkComment>>,
  body: string,
): Promise<WorkComment[]> {
  const recent: WorkComment[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 2 && recent.length < RECENT_COMMENTS; page++) {
    const result = await list({ limit: RECENT_COMMENTS, ...(cursor === undefined ? {} : { cursor }) });
    recent.push(...result.items);
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  return recent.filter((comment) => sameComment(comment.body, body)).map(({ raw: _raw, ...comment }) => {
    if (!comment.author) return comment;
    const { raw: _rawAuthor, ...author } = comment.author;
    return { ...comment, author };
  });
}

/** Leading spaces can make a code block, so only line endings and newlines at the end are ignored. */
function exactText(body: string): string {
  return body.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

/**
 * Whether a comment was certainly created after the plan. No single sign is enough: the list in the plan covers only
 * recent comments, the last activity may not include comments, and the local clock can differ from the one of the
 * provider. A clock that is ahead makes a real match look old, which costs a manual check but never a wrong receipt.
 */
function isNewSince(plan: PreparedCommentWorkChange, comment: WorkComment): boolean {
  if (!plan.duplicates || plan.duplicates.some((known) => known.id === comment.id)) return false;
  const created = Date.parse(comment.createdAt);
  // Some providers cut their times to whole seconds.
  const preparedAt = Math.floor(Date.parse(plan.preparedAt) / 1_000) * 1_000;
  return created > Date.parse(plan.current.updatedAt) && created >= preparedAt;
}

/** Installation tokens and narrow scopes may not read their own profile. Then nobody can say whose comment it is. */
async function ownId(adapter: WorkAdapter, options: { signal?: AbortSignal }): Promise<string | undefined> {
  try {
    return await adapter.currentUserId?.(options);
  } catch {
    return undefined;
  }
}

function duplicateWarning(item: WorkItem, [newest]: readonly WorkComment[]): WorkWarning[] {
  if (!newest) return [];
  const author = newest.author ? ` by ${newest.author.displayName}` : "";
  return [{
    code: "possible_duplicate",
    field: "comment",
    message: `${item.identifier} already has this comment${author}, posted ${newest.createdAt}${newest.url ? `: ${newest.url}` : ""}`,
  }];
}

type UnsignedPreparedWorkChange = PreparedWorkChange extends infer T
  ? T extends PreparedWorkChange ? Omit<T, "id" | "preparedAt" | "fingerprint"> : never
  : never;

function prepared<T extends UnsignedPreparedWorkChange>(
  input: T,
  now: Date,
): Extract<PreparedWorkChange, { action: T["action"] }> {
  const base = { ...input, id: changeId(), preparedAt: now.toISOString() };
  return { ...base, fingerprint: fingerprint(base) } as unknown as Extract<PreparedWorkChange, { action: T["action"] }>;
}

export function createWorkClient(options: WorkClientOptions): WorkClient {
  const { adapter } = options;
  const store = options.idempotencyStore ?? new MemoryIdempotencyStore();
  const now = options.now ?? (() => new Date());
  const idempotencyLocks = new Map<string, Promise<void>>();
  const listsComments = adapter.listComments !== undefined && adapter.capabilities.listComments !== false;

  const listComments: WorkClient["listComments"] = async (id, input = {}, callOptions) => {
    if (!listsComments) throw new WorkUnsupportedError(`${adapter.provider} does not support listing comments`, { provider: adapter.provider });
    assertNonEmpty(id, "id");
    assertLimit(input.limit);
    return adapter.listComments!(id, input, callOptions);
  };

  /** Copies a plan before the first await, because the caller could otherwise change it after it was validated. */
  const verified = <TChange extends PreparedWorkChange>(plan: TChange): TChange => {
    const change = structuredClone(plan);
    if (!["create", "update", "comment"].includes(change.action)) {
      throw new WorkValidationError(`Unknown prepared action: ${String(change.action)}`, {
        provider: adapter.provider,
        details: { action: change.action },
      });
    }
    if (change.provider !== adapter.provider) {
      throw new WorkValidationError(`Prepared change belongs to ${change.provider}, not ${adapter.provider}`);
    }
    const { fingerprint: suppliedFingerprint, ...unsigned } = change;
    if (fingerprint(unsigned) !== suppliedFingerprint) {
      throw new WorkValidationError("Prepared change was modified after preparation");
    }
    return change;
  };

  const getOr = async (fallback: WorkItem, id: string, readOptions: { signal?: AbortSignal }): Promise<WorkItem> => {
    try {
      return await adapter.get(id, readOptions);
    } catch {
      return fallback;
    }
  };

  /** The key is bound to this content, so only the item has to be read. It may have changed since that write. */
  const receiptFor = async (reference: CommitReference, change: PreparedWorkChange, readOptions: { signal?: AbortSignal }): Promise<CommitResult> => {
    const item = await adapter.get(reference.itemId, readOptions);
    const { action, committedAt, comment } = reference;
    if (action !== "comment") return { action, item, replayed: true, committedAt };
    return { action, item, replayed: true, committedAt, comment: { ...comment!, body: (change as PreparedCommentWorkChange).input.body } };
  };

  const storeKeyFor = (key: string): string => {
    assertNonEmpty(key, "idempotencyKey");
    return `${adapter.provider}:${key}`;
  };

  const rejectWarnings = (warnings: readonly WorkWarning[]): void => {
    if (!warnings.length) return;
    throw new WorkUnsupportedError("Prepared change contains warnings; inspect them and pass acceptWarnings: true to commit explicitly", {
      provider: adapter.provider,
      details: { warnings },
    });
  };

  return {
    provider: adapter.provider,
    capabilities: Object.freeze({
      ...adapter.capabilities,
      listComments: listsComments,
      concurrency: Object.freeze({ ...adapter.capabilities.concurrency }),
    }),

    async list(input = {}, callOptions) {
      assertLimit(input.limit);
      return adapter.list(input, callOptions);
    },

    async get(id, callOptions) {
      assertNonEmpty(id, "id");
      return adapter.get(id, callOptions);
    },

    listComments,

    async prepareCreate(input) {
      if (!adapter.capabilities.create) throw new WorkUnsupportedError(`${adapter.provider} does not support creating items`, { provider: adapter.provider });
      const create = withoutUndefined(structuredClone(input));
      assertNonEmpty(create.title, "title");
      const changes: WorkChangeField[] = Object.entries(create)
        .map(([field, after]) => ({ field, before: undefined, after: structuredClone(after) }));
      return prepared({
        action: "create",
        provider: adapter.provider,
        input: create,
        changes,
        warnings: warningsFor(adapter, create),
        summary: `Create “${create.title}” in ${adapter.provider}`,
      }, now());
    },

    async prepareUpdate(id, input, callOptions) {
      if (!adapter.capabilities.update) throw new WorkUnsupportedError(`${adapter.provider} does not support updating items`, { provider: adapter.provider });
      assertNonEmpty(id, "id");
      const update = withoutUndefined(structuredClone(input));
      if (Object.keys(update).length === 0) throw new WorkValidationError("Update must contain at least one field");
      if (update.title !== undefined) assertNonEmpty(update.title, "title");
      const ignoreCase = adapter.capabilities.labelChanges?.ignoreCase ?? false;
      assertLabelChanges(update, ignoreCase, adapter.provider);
      const current = await adapter.get(id, callOptions);
      const changes = changesForUpdate(current, update, ignoreCase);
      return prepared({
        action: "update",
        provider: adapter.provider,
        targetId: id,
        input: update,
        current,
        changes,
        warnings: warningsFor(adapter, update),
        summary: changes.length === 0
          ? `No changes for ${current.identifier}`
          : `Update ${current.identifier}: ${changes.map((change) => change.field).join(", ")}`,
        expectedRevision: current.revision,
      }, now());
    },

    async prepareComment(id, input, callOptions) {
      if (!adapter.capabilities.comments) throw new WorkUnsupportedError(`${adapter.provider} does not support comments`, { provider: adapter.provider });
      assertNonEmpty(id, "id");
      assertNonEmpty(input.body, "body");
      const comment = structuredClone(input);
      const { checkDuplicates = false, ...readOptions } = callOptions ?? {};
      const current = await adapter.get(id, readOptions);
      const duplicates = checkDuplicates ? await identicalComments((page) => listComments(id, page, readOptions), comment.body) : undefined;
      return prepared({
        action: "comment",
        provider: adapter.provider,
        targetId: id,
        input: comment,
        current,
        changes: [{ field: "comment", before: undefined, after: comment.body }],
        warnings: duplicateWarning(current, duplicates ?? []),
        ...(duplicates ? { duplicates } : {}),
        summary: `Comment on ${current.identifier}`,
        expectedRevision: current.revision,
      }, now());
    },

    async commit(plan, options = {}) {
      const change: PreparedWorkChange = verified(plan);
      const commitOptions = { ...options };
      const pending = commitOptions.acceptWarnings ? [] : change.warnings;
      const duplicate = (warning: WorkWarning): boolean => warning.code === "possible_duplicate";
      rejectWarnings(pending.filter((warning) => !duplicate(warning)));
      const key = commitOptions.idempotencyKey;
      const requestBinding = intentFingerprint(change);
      let storeKey: string | undefined;
      let leaseId: string | undefined;
      let releaseLock = (): void => {};
      if (key !== undefined) {
        const localStoreKey = storeKeyFor(key);
        storeKey = localStoreKey;
        const previousLock = idempotencyLocks.get(localStoreKey);
        let release!: () => void;
        const currentLock = new Promise<void>((resolve) => { release = resolve; });
        idempotencyLocks.set(localStoreKey, currentLock);
        if (previousLock) await previousLock;
        releaseLock = () => {
          release();
          if (idempotencyLocks.get(localStoreKey) === currentLock) idempotencyLocks.delete(localStoreKey);
        };
      }

      try {
        if (storeKey !== undefined) {
          const acquired = await store.acquire(storeKey, requestBinding);
          if (acquired.status === "completed" || acquired.status === "recorded") {
            const receivedAction = acquired.status === "completed" ? acquired.result.action : acquired.reference.action;
            if (receivedAction !== change.action) {
              throw new WorkValidationError("The idempotency store returned a receipt for a different action", {
                provider: adapter.provider,
                details: {
                  idempotencyKey: key,
                  expectedAction: change.action,
                  receivedAction,
                },
              });
            }
            return replayResult<typeof plan>(acquired.status === "completed"
              ? acquired.result
              : await receiptFor(acquired.reference, change, commitOptions.signal ? { signal: commitOptions.signal } : {}));
          }
          if (acquired.status === "conflict") {
            throw new WorkConflictError("Idempotency key was already used for a different prepared change", {
              provider: adapter.provider,
              details: { idempotencyKey: key },
            });
          }
          if (acquired.status === "in-flight") {
            throw new WorkInFlightError(undefined, {
              provider: adapter.provider,
              details: { idempotencyKey: key },
            });
          }
          if (acquired.status === "ambiguous") {
            throw new WorkAmbiguousCommitError(undefined, {
              provider: adapter.provider,
              // Nothing was sent now. An earlier commit with this key is the one that is unknown.
              details: { idempotencyKey: key, action: change.action, earlierAttempt: true },
            });
          }
          leaseId = acquired.leaseId;
        }

        let item: WorkItem;
        let comment;
        let mutationStarted = false;
        const startMutation = (): void => {
          throwIfAborted(commitOptions.signal);
          mutationStarted = true;
        };
        try {
          // The identical comment may be the one this very key posted, so the receipt was looked up first.
          rejectWarnings(pending);
          if (change.action === "create") {
            startMutation();
            item = await adapter.create(change.input, commitOptions.signal ? { signal: commitOptions.signal } : {});
          } else {
            const targetId = change.targetId;
            if (!targetId) throw new WorkValidationError("Prepared change is missing targetId");
            const current = await adapter.get(targetId, commitOptions.signal ? { signal: commitOptions.signal } : {});
            if (current.revision !== change.expectedRevision) {
              throw new WorkConflictError("The item changed after this change was prepared", {
                provider: adapter.provider,
                details: { expected: change.expectedRevision, actual: current.revision },
              });
            }
            if (change.action === "update") {
              if (change.changes.length === 0) item = current;
              else {
                startMutation();
                item = await adapter.update(targetId, effectiveUpdate(adapter, current, change.input), {
                  expectedRevision: change.expectedRevision,
                  ...(commitOptions.signal ? { signal: commitOptions.signal } : {}),
                });
              }
            } else {
              startMutation();
              comment = await adapter.addComment(targetId, change.input, commitOptions.signal ? { signal: commitOptions.signal } : {});
              // The comment is posted, so a failure to read the item again must not turn the receipt into an unknown outcome.
              item = await getOr(current, targetId, commitOptions.signal ? { signal: commitOptions.signal } : {});
            }
          }
        } catch (cause) {
          // Only the adapter can know that a failed write certainly did not arrive. Anything else stays ambiguous.
          const refused = typeof cause === "object" && cause !== null && (cause as { notApplied?: unknown }).notApplied === true;
          const unknown = mutationStarted && !refused;
          if (storeKey !== undefined && leaseId !== undefined) {
            const outcome = unknown ? "ambiguous" : "retryable";
            try {
              await store.abandon(storeKey, leaseId, outcome);
            } catch (storeCause) {
              throw new WorkAmbiguousCommitError("The idempotency claim could not be updated after a failed attempt", {
                provider: adapter.provider,
                cause: storeCause,
                details: { idempotencyKey: key, providerCause: cause },
              });
            }
          }
          if (unknown) {
            throw new WorkAmbiguousCommitError(undefined, {
              provider: adapter.provider,
              cause,
              details: { idempotencyKey: key, action: change.action },
            });
          }
          throw cause;
        }

        const committedAt = now().toISOString();
        const result: CommitResult = change.action === "comment"
          ? {
              action: "comment",
              item,
              comment: comment!,
              replayed: false,
              committedAt,
            }
          : {
              action: change.action,
              item,
              replayed: false,
              committedAt,
            };
        if (storeKey !== undefined && leaseId !== undefined) {
          try {
            await store.complete(storeKey, leaseId, result);
          } catch (cause) {
            try {
              await store.abandon(storeKey, leaseId, "ambiguous");
            } catch { /* The same store has just failed. An unfinished claim counts as unknown too. */ }
            throw new WorkAmbiguousCommitError("The provider write succeeded, but its durable receipt could not be stored", {
              provider: adapter.provider,
              cause,
              details: { idempotencyKey: key, result },
            });
          }
        }
        return result as CommitResultFor<typeof plan>;
      } finally {
        releaseLock();
      }
    },

    async reconcileComment(plan, options = {}) {
      const change = verified(plan);
      const { idempotencyKey, signal } = options;
      const storeKey = idempotencyKey === undefined ? undefined : storeKeyFor(idempotencyKey);
      if (change.action !== "comment") throw new WorkValidationError("Only comments can be reconciled", { provider: adapter.provider });
      const readOptions = signal ? { signal } : {};
      const candidates = await identicalComments((page) => listComments(change.targetId, page, readOptions), change.input.body);
      if (!candidates.length) return { status: "not_found" };
      const recent = candidates.filter((match) => isNewSince(change, match) && exactText(match.body) === exactText(change.input.body));
      const self = recent.length ? await ownId(adapter, readOptions) : undefined;
      const comment = self === undefined ? undefined : recent.filter((match) => match.author?.id === self).at(-1);
      if (!comment) return { status: "unknown", candidates };
      const result: CommentCommitResult = {
        action: "comment",
        item: await getOr(change.current, change.targetId, readOptions),
        comment,
        replayed: true,
        committedAt: comment.createdAt,
      };
      if (storeKey !== undefined) await store.resolve?.(storeKey, intentFingerprint(change), result);
      return { status: "applied", result };
    },

    async releaseUnknown(plan, idempotencyKey) {
      const change = verified(plan);
      const storeKey = storeKeyFor(idempotencyKey);
      if (!store.resolve) throw new WorkUnsupportedError("This idempotency store cannot release a key", { provider: adapter.provider });
      return store.resolve(storeKey, intentFingerprint(change));
    },
  };
}
