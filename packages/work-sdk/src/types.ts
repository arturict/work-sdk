export type WorkProvider = "github" | "linear" | "jira" | "azure-devops" | "gitlab" | (string & {});

export type WorkItemKind = "issue" | "task" | "bug" | "story" | "epic" | "subtask" | "other";
export type WorkItemState = "backlog" | "unstarted" | "started" | "completed" | "canceled" | "unknown";
export type WorkItemPriority = "urgent" | "high" | "medium" | "low" | "none" | "unknown";

export interface WorkUser {
  /** Provider reference accepted by assignee write operations. */
  id: string;
  /** Human-readable provider handle when it differs from the writable id. */
  handle?: string;
  displayName: string;
  email?: string;
  avatarUrl?: string;
  provider: WorkProvider;
  raw?: unknown;
}

export interface WorkProject {
  id: string;
  key?: string;
  name: string;
  provider: WorkProvider;
  raw?: unknown;
}

export interface WorkLabel {
  id?: string;
  name: string;
  color?: string;
}

export interface WorkItem {
  id: string;
  identifier: string;
  provider: WorkProvider;
  kind: WorkItemKind;
  title: string;
  description?: string;
  state: WorkItemState;
  stateName: string;
  priority: WorkItemPriority;
  priorityName?: string;
  url?: string;
  project?: WorkProject;
  assignees: WorkUser[];
  labels: WorkLabel[];
  parentId?: string;
  createdAt: string;
  updatedAt: string;
  revision: string;
  raw?: unknown;
}

export interface WorkComment {
  id: string;
  body: string;
  author?: WorkUser;
  createdAt: string;
  updatedAt?: string;
  url?: string;
  raw?: unknown;
}

export interface ListWorkItemsInput {
  project?: string;
  assignee?: string;
  state?: WorkItemState | WorkItemState[];
  labels?: string[];
  query?: string;
  limit?: number;
  cursor?: string;
}

export interface WorkPage<T> {
  items: T[];
  nextCursor?: string;
}

export interface CreateWorkItemInput {
  title: string;
  description?: string;
  kind?: WorkItemKind;
  project?: string;
  assigneeIds?: string[];
  labels?: string[];
  state?: string;
  priority?: WorkItemPriority;
  parentId?: string;
}

export interface UpdateWorkItemInput {
  title?: string;
  description?: string | null;
  state?: string;
  priority?: WorkItemPriority;
  assigneeIds?: string[];
  /** Replaces all labels. Use `addLabels` and `removeLabels` to leave the others alone. */
  labels?: string[];
  /** Labels to add. Ones the item already has are ignored. Cannot be combined with `labels`. */
  addLabels?: string[];
  /** Labels to remove. Ones the item does not have are ignored. Cannot be combined with `labels`. */
  removeLabels?: string[];
  parentId?: string | null;
}

export interface ListCommentsInput {
  /** Page size from 1 to 100. A page can hold fewer comments and still have a `nextCursor`. */
  limit?: number;
  cursor?: string;
}

export interface AddCommentInput {
  body: string;
}

export type WorkAction = "create" | "update" | "comment";

export interface WorkCapabilities {
  create: boolean;
  update: boolean;
  comments: boolean;
  /** Whether existing comments can be read. Absent on adapters written before this capability existed. */
  listComments?: boolean;
  labels: boolean;
  /**
   * Set by adapters whose `update` accepts `addLabels` and `removeLabels`. For others the client sends the complete
   * set instead. `ignoreCase` says whether the provider treats `Bug` and `bug` as the same label.
   */
  labelChanges?: { ignoreCase: boolean };
  multipleAssignees: boolean;
  priorities: boolean;
  parentLinks: boolean;
  states: boolean;
  customStates: boolean;
  search: boolean;
  /** @deprecated Use `concurrency` to distinguish atomic and best-effort checks. */
  optimisticConcurrency: boolean;
  concurrency: {
    update: "atomic" | "preflight" | "none";
    comment: "atomic" | "preflight" | "none";
  };
}

export interface WorkChangeField {
  field: string;
  before: unknown;
  after: unknown;
}

export interface WorkWarning {
  code: "unsupported_field" | "lossy_mapping" | "ambiguous_value" | "provider_limitation" | "possible_duplicate";
  message: string;
  field?: string;
}

interface PreparedWorkChangeBase<TAction extends WorkAction, TInput> {
  readonly id: string;
  readonly action: TAction;
  readonly provider: WorkProvider;
  readonly input: TInput;
  readonly current?: WorkItem;
  readonly changes: WorkChangeField[];
  readonly warnings: WorkWarning[];
  readonly summary: string;
  readonly expectedRevision?: string;
  readonly preparedAt: string;
  readonly fingerprint: string;
}

export interface PreparedCreateWorkChange extends PreparedWorkChangeBase<"create", CreateWorkItemInput> {
  readonly targetId?: never;
}

export interface PreparedUpdateWorkChange extends PreparedWorkChangeBase<"update", UpdateWorkItemInput> {
  readonly targetId: string;
  readonly current: WorkItem;
  readonly expectedRevision: string;
}

export interface PreparedCommentWorkChange extends PreparedWorkChangeBase<"comment", AddCommentInput> {
  readonly targetId: string;
  readonly current: WorkItem;
  readonly expectedRevision: string;
  /** Recent comments with the same text, newest first. Absent when `checkDuplicates` was not requested. */
  readonly duplicates?: WorkComment[];
}

export type PreparedWorkChange =
  | PreparedCreateWorkChange
  | PreparedUpdateWorkChange
  | PreparedCommentWorkChange;

export interface PrepareCommentOptions {
  /**
   * Reads the newest comments of the item and adds a `possible_duplicate` warning when one has the same text.
   * Needs an adapter that can list comments. Covers about the last 100 comments.
   */
  checkDuplicates?: boolean;
  signal?: AbortSignal;
}

export interface CommitOptions {
  idempotencyKey?: string;
  acceptWarnings?: boolean;
  signal?: AbortSignal;
}

interface CommitResultBase<TAction extends WorkAction> {
  action: TAction;
  item: WorkItem;
  replayed: boolean;
  committedAt: string;
}

export interface CreateCommitResult extends CommitResultBase<"create"> {
  comment?: never;
}

export interface UpdateCommitResult extends CommitResultBase<"update"> {
  comment?: never;
}

export interface CommentCommitResult extends CommitResultBase<"comment"> {
  comment: WorkComment;
}

export type CommitResult = CreateCommitResult | UpdateCommitResult | CommentCommitResult;

export type CommitResultFor<TChange extends PreparedWorkChange> =
  TChange extends PreparedCreateWorkChange ? CreateCommitResult
    : TChange extends PreparedUpdateWorkChange ? UpdateCommitResult
      : TChange extends PreparedCommentWorkChange ? CommentCommitResult
        : CommitResult;

export interface WorkAdapter {
  readonly provider: WorkProvider;
  readonly capabilities: WorkCapabilities;
  list(input?: ListWorkItemsInput, options?: { signal?: AbortSignal }): Promise<WorkPage<WorkItem>>;
  get(id: string, options?: { signal?: AbortSignal }): Promise<WorkItem>;
  create(input: CreateWorkItemInput, options?: { signal?: AbortSignal }): Promise<WorkItem>;
  update(id: string, input: UpdateWorkItemInput, options?: { expectedRevision?: string; signal?: AbortSignal }): Promise<WorkItem>;
  addComment(id: string, input: AddCommentInput, options?: { signal?: AbortSignal }): Promise<WorkComment>;
  /** Returns the comments of an item, newest first. */
  listComments?(id: string, input?: ListCommentsInput, options?: { signal?: AbortSignal }): Promise<WorkPage<WorkComment>>;
  /**
   * The `WorkUser.id` that new comments get as their author. Without it, or when the credentials may not read it, a
   * comment that is found after a lost answer is only reported and never taken for the lost one.
   */
  currentUserId?(options?: { signal?: AbortSignal }): Promise<string>;
}

/** What a store has to remember about a finished write if it does not want to keep the content of the item. */
export interface CommitReference {
  action: WorkAction;
  itemId: string;
  committedAt: string;
  comment?: Pick<WorkComment, "id" | "createdAt" | "url">;
}

export type IdempotencyAcquireResult =
  | { status: "acquired"; leaseId: string }
  | { status: "completed"; result: CommitResult }
  /** Completed as well. The client reads the item again to build the receipt. */
  | { status: "recorded"; reference: CommitReference }
  | { status: "in-flight" }
  | { status: "ambiguous" }
  | { status: "conflict" };

export interface IdempotencyStore {
  /**
   * Atomically claims a business key for one normalized intent. Implementations
   * must never return `acquired` to two active callers for the same key.
   */
  acquire(
    key: string,
    intentFingerprint: string,
  ): Promise<IdempotencyAcquireResult> | IdempotencyAcquireResult;
  /** Atomically replaces the active lease with a durable receipt. */
  complete(key: string, leaseId: string, result: CommitResult): Promise<void> | void;
  /**
   * Releases a definitely side-effect-free attempt, or permanently marks an
   * attempt whose provider outcome requires reconciliation.
   */
  abandon(
    key: string,
    leaseId: string,
    outcome: "retryable" | "ambiguous",
  ): Promise<void> | void;
  /**
   * Settles an attempt whose outcome was unknown: with a result it becomes completed, without one the key is
   * free again. Must change nothing and return false unless the key is ambiguous and belongs to this intent.
   * Optional; without it the application has to settle its own records.
   */
  resolve?(
    key: string,
    intentFingerprint: string,
    result?: CommitResult,
  ): Promise<boolean> | boolean;
}

export interface ReconcileOptions {
  /** The key of the unknown attempt. If the comment has certainly arrived, the key is settled and returns this receipt from then on. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export type ReconcileResult =
  /** The exact text is on the item, posted by the same account, and certainly after the plan was made. Needs a plan prepared with `checkDuplicates`. */
  | { status: "applied"; result: CommentCommitResult }
  /** Comments with the same or nearly the same text exist, but they may be older or from somebody else. Nothing was settled. */
  | { status: "unknown"; candidates: WorkComment[] }
  /** The comment is not visible. This is no proof that it will not appear, because a request can still be on its way. */
  | { status: "not_found" };

export interface WorkClientOptions {
  adapter: WorkAdapter;
  idempotencyStore?: IdempotencyStore;
  now?: () => Date;
}
