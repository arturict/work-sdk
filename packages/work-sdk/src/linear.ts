import {
  WorkAuthenticationError,
  WorkAuthorizationError,
  WorkConflictError,
  WorkError,
  WorkNotFoundError,
  WorkRateLimitError,
  WorkUnsupportedError,
  WorkValidationError,
} from "./errors.js";
import { afterCreate, isRefusal, providerFetch, requireFields, requireList, retryAfterMs, throwIfAborted, trackWrites, type WorkFetch } from "./http.js";
import { assertLabelChanges, fingerprint, labelChanges, pageLimit } from "./internal.js";
import { linearPriority, linearState } from "./mapping.js";
import type {
  AddCommentInput, CreateWorkItemInput, ListCommentsInput, ListWorkItemsInput, UpdateWorkItemInput, WorkAdapter,
  WorkComment, WorkItem, WorkItemKind, WorkItemPriority, WorkItemState, WorkPage, WorkUser,
} from "./types.js";

export interface LinearWorkAdapterOptions {
  apiKey?: string;
  accessToken?: string;
  teamId?: string;
  fetch?: WorkFetch;
  endpoint?: string;
}

interface LinearUser { id: string; name?: string; displayName?: string; email?: string; avatarUrl?: string }
interface LinearState { id: string; name: string; type: string }
interface LinearLabel { id: string; name: string; color?: string; isGroup?: boolean; team?: { id: string } | null }
interface LinearIssue {
  id: string; identifier: string; title: string; description?: string | null; priority?: number;
  url?: string; createdAt: string; updatedAt: string; canceledAt?: string | null; completedAt?: string | null;
  state?: LinearState | null; assignee?: LinearUser | null; labels?: { nodes: LinearLabel[] } | LinearLabel[];
  team?: { id: string; key?: string; name: string } | null; project?: { id: string; slugId?: string; name: string } | null;
  parent?: { id: string } | null;
}
interface LinearComment { id: string; body: string; createdAt: string; updatedAt?: string; url?: string; user?: LinearUser | null }

const ISSUE_FIELDS = `
  id identifier title description priority url createdAt updatedAt canceledAt completedAt
  state { id name type }
  assignee { id name displayName email avatarUrl }
  labels { nodes { id name color } }
  team { id key name }
  project { id slugId name }
  parent { id }
`;

const COMMENT_FIELDS = "id body createdAt updatedAt url user { id name displayName email avatarUrl }";

function mapUser(value: LinearUser): WorkUser {
  return {
    id: value.id, displayName: value.displayName ?? value.name ?? value.email ?? value.id,
    ...(value.email ? { email: value.email } : {}), ...(value.avatarUrl ? { avatarUrl: value.avatarUrl } : {}),
    provider: "linear", raw: value,
  };
}

function priorityValue(value: WorkItemPriority): number {
  const result = ({ none: 0, urgent: 1, high: 2, medium: 3, low: 4 } as Partial<Record<WorkItemPriority, number>>)[value];
  if (result === undefined) throw new WorkValidationError(`Unknown Linear priority: ${value}`, { provider: "linear" });
  return result;
}

function mapKind(value: LinearIssue): WorkItemKind {
  return value.parent ? "subtask" : "issue";
}

function labels(value: LinearIssue): LinearLabel[] {
  if (!value.labels) return [];
  return Array.isArray(value.labels) ? value.labels : value.labels.nodes;
}

function revision(value: LinearIssue): string {
  return fingerprint({
    title: value.title, description: value.description, priority: value.priority, state: value.state?.id,
    assignee: value.assignee?.id, labels: labels(value).map((item) => item.id), project: value.project?.id,
    parent: value.parent?.id, updatedAt: value.updatedAt,
  });
}

function mapIssue(value: LinearIssue): WorkItem {
  requireFields("linear", "Linear", value, ["id", "identifier", "title", "createdAt", "updatedAt"]);
  return {
    id: value.id, identifier: value.identifier, provider: "linear", kind: mapKind(value), title: value.title,
    ...(value.description == null ? {} : { description: value.description }), state: linearState(value.state),
    stateName: value.state?.name ?? "Unknown", priority: linearPriority(value.priority),
    priorityName: linearPriority(value.priority), ...(value.url ? { url: value.url } : {}),
    ...(value.project ? { project: { id: value.project.id, ...(value.project.slugId ? { key: value.project.slugId } : {}), name: value.project.name, provider: "linear" as const, raw: value.project } }
      : value.team ? { project: { id: value.team.id, ...(value.team.key ? { key: value.team.key } : {}), name: value.team.name, provider: "linear" as const, raw: value.team } } : {}),
    assignees: value.assignee ? [mapUser(value.assignee)] : [],
    labels: labels(value).map((item) => ({ id: item.id, name: item.name, ...(item.color ? { color: item.color } : {}) })),
    ...(value.parent ? { parentId: value.parent.id } : {}), createdAt: value.createdAt, updatedAt: value.updatedAt,
    revision: revision(value), raw: value,
  };
}

function mapComment(value: LinearComment): WorkComment {
  requireFields("linear", "Linear", value, ["id", "createdAt"]);
  return {
    id: value.id, body: value.body, ...(value.user ? { author: mapUser(value.user) } : {}), createdAt: value.createdAt,
    ...(value.updatedAt ? { updatedAt: value.updatedAt } : {}), ...(value.url ? { url: value.url } : {}), raw: value,
  };
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error && "message" in error && typeof error.message === "string") return error.message;
  return "Linear rejected the request";
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || !error || !("extensions" in error)) return undefined;
  const extensions = error.extensions;
  return typeof extensions === "object" && extensions && "code" in extensions && typeof extensions.code === "string"
    ? extensions.code : undefined;
}

/**
 * Linear sends Retry-After with rate-limit errors. Without it, the reset of the
 * exhausted window applies: requests, complexity, or a single endpoint. Resets
 * are epoch timestamps in milliseconds.
 */
function linearRetryAfter(response: Response): number | undefined {
  const standard = retryAfterMs(response);
  if (standard !== undefined) return standard;
  const header = (name: string): string | undefined => response.headers.get(name)?.trim() || undefined;
  const windows = ["endpoint-requests", "complexity", "requests"];
  const exhausted = windows.find((name) => Number(header(`x-ratelimit-${name}-remaining`) ?? Number.NaN) <= 0) ?? "requests";
  const reset = Number(header(`x-ratelimit-${exhausted}-reset`) ?? Number.NaN);
  return Number.isFinite(reset) ? Math.max(0, reset - Date.now()) : undefined;
}

function linearError(status: number, errors: unknown[], response: Response): never {
  const first = errors[0];
  const code = errorCode(first)?.toUpperCase();
  const message = errorMessage(first);
  const common = { provider: "linear" as const, status, details: errors };
  if (status === 401 || code === "AUTHENTICATION_ERROR" || code === "UNAUTHENTICATED") throw new WorkAuthenticationError(message, common);
  if (status === 403 || code === "FORBIDDEN") throw new WorkAuthorizationError(message, common);
  if (code === "RATELIMITED" || status === 429) {
    const retry = linearRetryAfter(response);
    throw new WorkRateLimitError(message, { ...common, ...(retry === undefined ? {} : { retryAfterMs: retry }) });
  }
  // Linear reports a missing entity as a generic input error, so the message is the only signal.
  if (code === "NOT_FOUND" || /^entity not found\b/i.test(message)) throw new WorkNotFoundError(message, common);
  if (code === "CONFLICT") throw new WorkConflictError(message, common);
  if (status === 400 || code === "BAD_USER_INPUT" || code === "INVALID_INPUT" || code === "INPUT_ERROR") throw new WorkValidationError(message, common);
  throw new WorkError(message, { ...common, code: "provider" });
}

const REFUSAL_CODES = new Set([
  "AUTHENTICATION_ERROR", "UNAUTHENTICATED", "FORBIDDEN", "RATELIMITED", "NOT_FOUND",
  "BAD_USER_INPUT", "INVALID_INPUT", "INPUT_ERROR", "GRAPHQL_VALIDATION_FAILED", "GRAPHQL_PARSE_FAILED",
]);

/**
 * GraphQL answers most failures with the same status, so the errors themselves decide. One below the mutation
 * field, such as an unreadable `comment.user`, appears after the write was applied.
 */
function isLinearRefusal(error: WorkError): boolean {
  if (!Array.isArray(error.details) || !error.details.length) return isRefusal(error);
  if (error.status === 408 || (error.status ?? 0) >= 500) return false;
  return error.details.every((entry: { path?: unknown } | null) =>
    REFUSAL_CODES.has(errorCode(entry)?.toUpperCase() ?? "") && (!Array.isArray(entry?.path) || entry.path.length <= 1));
}

function stateTypes(input: WorkItemState | WorkItemState[]): string[] {
  return (Array.isArray(input) ? input : [input]).flatMap((value) => value === "backlog" ? ["triage", "backlog"]
    : value === "canceled" ? ["canceled", "duplicate"]
      : value === "unknown" ? [] : [value]);
}

function validateSingleAssignee(ids: string[] | undefined): void {
  if (ids && ids.length > 1) throw new WorkValidationError("Linear supports one assignee per issue", { provider: "linear", details: { field: "assigneeIds" } });
}

export function linearWorkAdapter(options: LinearWorkAdapterOptions): WorkAdapter {
  if (options.apiKey !== undefined && options.accessToken !== undefined) {
    throw new WorkValidationError("Configure either apiKey or accessToken, not both", { provider: "linear" });
  }
  if (options.apiKey !== undefined && !options.apiKey.trim()) {
    throw new WorkValidationError("apiKey must not be empty", { provider: "linear" });
  }
  if (options.accessToken !== undefined && !options.accessToken.trim()) {
    throw new WorkValidationError("accessToken must not be empty", { provider: "linear" });
  }
  const fetcher = options.fetch ?? globalThis.fetch;
  const endpoint = options.endpoint ?? "https://api.linear.app/graphql";
  const credential = options.accessToken ? `Bearer ${options.accessToken}` : options.apiKey;
  const graphql = async <T>(query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    const response = await providerFetch(fetcher, "linear", "Linear", endpoint, {
      method: "POST", ...(signal ? { signal } : {}), headers: { "content-type": "application/json", ...(credential ? { authorization: credential } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    let payload: { data?: T; errors?: unknown[] };
    try { payload = await response.json() as typeof payload; }
    catch (cause) {
      // Proxies in front of the API answer throttled or rejected requests without a GraphQL body.
      if ([401, 403, 429].includes(response.status)) linearError(response.status, [], response);
      throw new WorkError("Linear returned invalid JSON", { code: "provider", provider: "linear", status: response.status, cause });
    }
    if (!response.ok || payload.errors?.length) linearError(response.status, payload.errors ?? [], response);
    if (!payload.data) throw new WorkError("Linear response did not contain data", { code: "provider", provider: "linear", status: response.status });
    return payload.data;
  };

  const get = async (id: string, signal?: AbortSignal): Promise<WorkItem> => {
    const data = await graphql<{ issue?: LinearIssue | null }>(`query WorkSdkIssue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id }, signal);
    if (!data.issue) throw new WorkNotFoundError(`Linear issue ${id} was not found`, { provider: "linear" });
    return mapIssue(data.issue);
  };

  const resolveState = async (value: string, teamId: string | undefined, signal?: AbortSignal): Promise<string> => {
    if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(value)) return value;
    const canonicalTypes = value === "backlog" ? ["triage", "backlog"]
      : ["unstarted", "started", "completed", "canceled"].includes(value.toLowerCase()) ? [value.toLowerCase()] : undefined;
    const data = await graphql<{ workflowStates: { nodes: LinearState[] } }>(
      `query WorkSdkStates($filter: WorkflowStateFilter) { workflowStates(filter: $filter, first: 20) { nodes { id name type } } }`,
      { filter: { ...(canonicalTypes ? { type: { in: canonicalTypes } } : { name: { eqIgnoreCase: value } }), ...(teamId ? { team: { id: { eq: teamId } } } : {}) } }, signal,
    );
    if (data.workflowStates.nodes.length !== 1) throw new WorkValidationError(`Linear state '${value}' did not resolve uniquely`, { provider: "linear", details: { candidates: data.workflowStates.nodes } });
    return data.workflowStates.nodes[0]!.id;
  };

  const resolveLabels = async (names: string[], teamId: string | undefined, signal?: AbortSignal): Promise<string[]> => {
    if (!names.length) return [];
    const data = await graphql<{ issueLabels: { nodes: LinearLabel[] } }>(
      `query WorkSdkLabels($filter: IssueLabelFilter) { issueLabels(filter: $filter, first: 250) { nodes { id name color isGroup team { id } } } }`,
      { filter: { or: names.map((name) => ({ name: { eqIgnoreCase: name } })) } }, signal,
    );
    // Teams can reuse a label name, and Linear rejects labels of unrelated teams. Label groups cannot be applied.
    const assignable = data.issueLabels.nodes.filter((label) => !label.isGroup);
    const candidates = new Map(names.map((name) => {
      const matches = assignable.filter((label) => label.name.toLowerCase() === name.toLowerCase());
      const own = matches.filter((label) => teamId !== undefined && label.team?.id === teamId);
      const workspace = matches.filter((label) => !label.team);
      return [name, own.length ? own : workspace.length ? workspace : matches] as const;
    }));
    const missing = names.filter((name) => !candidates.get(name)!.length);
    if (missing.length) throw new WorkValidationError("Some Linear labels were not found", { provider: "linear", details: { field: "labels", missing } });
    const ambiguous = names.filter((name) => candidates.get(name)!.length > 1);
    if (ambiguous.length) throw new WorkValidationError("Some Linear labels exist in several teams", { provider: "linear", details: { field: "labels", ambiguous } });
    return names.map((name) => candidates.get(name)![0]!.id);
  };

  return {
    provider: "linear",
    capabilities: Object.freeze({
      create: Boolean(options.teamId), update: true, comments: true, listComments: true, labels: true, labelChanges: { ignoreCase: true }, multipleAssignees: false,
      priorities: true, parentLinks: true, states: true, customStates: true, search: true,
      optimisticConcurrency: true,
      concurrency: { update: "preflight", comment: "preflight" } as const,
    }),
    async list(input: ListWorkItemsInput = {}, callOptions): Promise<WorkPage<WorkItem>> {
      throwIfAborted(callOptions?.signal);
      const limit = input.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new WorkValidationError("limit must be between 1 and 100", { provider: "linear" });
      const clauses: Record<string, unknown>[] = [];
      if (options.teamId) clauses.push({ team: { id: { eq: options.teamId } } });
      if (input.project) clauses.push({ project: { id: { eq: input.project } } });
      if (input.assignee) clauses.push({ assignee: { id: { eq: input.assignee } } });
      if (input.labels?.length) clauses.push(...input.labels.map((name) => ({ labels: { name: { eqIgnoreCase: name } } })));
      if (input.state !== undefined) {
        const types = stateTypes(input.state);
        if (types.length === 0) return { items: [] };
        if (types.length) clauses.push({ state: { type: { in: types } } });
      }
      if (input.query) clauses.push({ or: [{ title: { containsIgnoreCase: input.query } }, { description: { containsIgnoreCase: input.query } }] });
      const filter = clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0]! : { and: clauses };
      const data = await graphql<{ issues: { nodes: LinearIssue[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } } }>(
        `query WorkSdkIssues($first: Int!, $after: String, $filter: IssueFilter) { issues(first: $first, after: $after, filter: $filter) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { first: limit, after: input.cursor ?? null, filter }, callOptions?.signal,
      );
      return {
        items: data.issues.nodes.map(mapIssue),
        ...(data.issues.pageInfo.hasNextPage && data.issues.pageInfo.endCursor ? { nextCursor: data.issues.pageInfo.endCursor } : {}),
      };
    },
    get(id, callOptions) { return get(id, callOptions?.signal); },
    create(input: CreateWorkItemInput, callOptions) {
      return trackWrites(async (send) => {
        throwIfAborted(callOptions?.signal);
        if (!input.title.trim()) throw new WorkValidationError("title must not be empty", { provider: "linear" });
        if (!options.teamId) throw new WorkValidationError("teamId is required to create Linear issues", { provider: "linear" });
        if (input.kind !== undefined && !["issue", "task", "other"].includes(input.kind)) {
          throw new WorkUnsupportedError("Linear does not expose a portable issue-type field", { provider: "linear", details: { field: "kind", value: input.kind } });
        }
        validateSingleAssignee(input.assigneeIds);
        const createInput: Record<string, unknown> = { teamId: options.teamId, title: input.title };
        if (input.description !== undefined) createInput.description = input.description;
        if (input.project !== undefined) createInput.projectId = input.project;
        if (input.assigneeIds !== undefined) createInput.assigneeId = input.assigneeIds[0] ?? null;
        if (input.labels !== undefined) createInput.labelIds = await resolveLabels(input.labels, options.teamId, callOptions?.signal);
        if (input.state !== undefined) createInput.stateId = await resolveState(input.state, options.teamId, callOptions?.signal);
        if (input.priority !== undefined) createInput.priority = priorityValue(input.priority);
        if (input.parentId !== undefined) createInput.parentId = input.parentId;
        const data = await send(() => graphql<{ issueCreate: { success: boolean; issue?: LinearIssue | null } }>(
          `mutation WorkSdkIssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
          { input: createInput }, callOptions?.signal,
        ));
        if (!data.issueCreate.success || !data.issueCreate.issue) throw new WorkError("Linear did not create the issue", { code: "provider", provider: "linear", details: data.issueCreate });
        const { id, identifier } = data.issueCreate.issue;
        return afterCreate("linear", "Linear", identifier, () => get(id, callOptions?.signal));
      }, isLinearRefusal);
    },
    update(id: string, input: UpdateWorkItemInput, callOptions) {
      return trackWrites(async (send) => {
        throwIfAborted(callOptions?.signal);
        validateSingleAssignee(input.assigneeIds);
        assertLabelChanges(input, true, "linear");
        const current = await get(id, callOptions?.signal);
        if (callOptions?.expectedRevision && current.revision !== callOptions.expectedRevision) {
          throw new WorkConflictError("Linear issue changed after it was prepared", { provider: "linear", details: { expected: callOptions.expectedRevision, actual: current.revision } });
        }
        // States and labels belong to the team of the issue, which can differ from the configured one.
        const teamId = (current.raw as LinearIssue).team?.id ?? options.teamId;
        const updateInput: Record<string, unknown> = {};
        if (input.title !== undefined) updateInput.title = input.title;
        if (input.description !== undefined) updateInput.description = input.description;
        if (input.assigneeIds !== undefined) updateInput.assigneeId = input.assigneeIds[0] ?? null;
        if (input.labels !== undefined) updateInput.labelIds = await resolveLabels(input.labels, teamId, callOptions?.signal);
        const { add, remove } = labelChanges(current.labels.map((label) => label.name), input, true);
        if (add.length) updateInput.addedLabelIds = await resolveLabels(add, teamId, callOptions?.signal);
        if (remove.length) updateInput.removedLabelIds = current.labels.filter((label) => remove.includes(label.name)).map((label) => label.id);
        if (input.state !== undefined) updateInput.stateId = await resolveState(input.state, teamId, callOptions?.signal);
        if (input.priority !== undefined) updateInput.priority = priorityValue(input.priority);
        if (input.parentId !== undefined) updateInput.parentId = input.parentId;
        if (Object.keys(updateInput).length) {
          const data = await send(() => graphql<{ issueUpdate: { success: boolean } }>(
            `mutation WorkSdkIssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
            { id, input: updateInput }, callOptions?.signal,
          ));
          if (!data.issueUpdate.success) throw new WorkError("Linear did not update the issue", { code: "provider", provider: "linear" });
        }
        return get(id, callOptions?.signal);
      }, isLinearRefusal);
    },
    addComment(id: string, input: AddCommentInput, callOptions) {
      return trackWrites(async (send) => {
        throwIfAborted(callOptions?.signal);
        if (!input.body.trim()) throw new WorkValidationError("body must not be empty", { provider: "linear" });
        const data = await send(() => graphql<{ commentCreate: { success: boolean; comment?: LinearComment | null } }>(
          `mutation WorkSdkCommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { ${COMMENT_FIELDS} } } }`,
          { input: { issueId: id, body: input.body } }, callOptions?.signal,
        ));
        if (!data.commentCreate.success || !data.commentCreate.comment) throw new WorkError("Linear did not create the comment", { code: "provider", provider: "linear" });
        return mapComment(data.commentCreate.comment);
      }, isLinearRefusal);
    },
    async currentUserId(callOptions) {
      const { viewer } = await graphql<{ viewer: { id: string } }>("query WorkSdkViewer { viewer { id } }", {}, callOptions?.signal);
      return requireFields("linear", "Linear", viewer, ["id"]).id;
    },
    async listComments(id: string, input: ListCommentsInput = {}, callOptions): Promise<WorkPage<WorkComment>> {
      throwIfAborted(callOptions?.signal);
      const first = pageLimit(input.limit, 50, "linear");
      const data = await graphql<{ issue?: { comments: { nodes: LinearComment[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } } } | null }>(
        `query WorkSdkComments($id: String!, $first: Int!, $after: String) { issue(id: $id) { comments(first: $first, after: $after, orderBy: createdAt) { nodes { ${COMMENT_FIELDS} } pageInfo { hasNextPage endCursor } } } }`,
        { id, first, after: input.cursor ?? null }, callOptions?.signal,
      );
      if (!data.issue) throw new WorkNotFoundError(`Linear issue ${id} was not found`, { provider: "linear" });
      const { nodes, pageInfo } = data.issue.comments;
      return {
        items: requireList("linear", "Linear", nodes).map(mapComment),
        ...(pageInfo.hasNextPage && pageInfo.endCursor ? { nextCursor: pageInfo.endCursor } : {}),
      };
    },
  };
}

export const linear = linearWorkAdapter;
