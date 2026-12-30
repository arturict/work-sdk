import { Buffer } from "node:buffer";

import {
  WorkAuthenticationError,
  WorkAuthorizationError,
  WorkConflictError,
  WorkUnsupportedError,
  WorkValidationError,
} from "./errors.js";
import { httpError, providerFetch, readBody, requireFields, requireList, retryAfterMs, throwIfAborted, trackWrites, type WorkFetch } from "./http.js";
import { assertLabelChanges, pageLimit, requiredOption, sameNames, withAllLabels } from "./internal.js";
import { AZURE_KINDS, AZURE_PRIORITIES, AZURE_STATES, azureTags } from "./mapping.js";
import type {
  AddCommentInput,
  CreateWorkItemInput,
  ListCommentsInput,
  ListWorkItemsInput,
  UpdateWorkItemInput,
  WorkAdapter,
  WorkComment,
  WorkItem,
  WorkItemKind,
  WorkItemPriority,
  WorkItemState,
  WorkPage,
  WorkUser,
} from "./types.js";

export type AzureDevOpsAuth =
  | { type: "entra"; token: string }
  | { type: "pat"; token: string };

export interface AzureDevOpsWorkAdapterOptions {
  organization: string;
  project: string;
  auth?: AzureDevOpsAuth;
  fetch?: WorkFetch;
  /** Replaces `https://dev.azure.com/{organization}` for Azure DevOps Server or proxies. */
  apiBaseUrl?: string;
  defaultWorkItemType?: string;
  /** Maps provider state names to normalized Work SDK states. Keys are case-insensitive. */
  stateMap?: Readonly<Record<string, WorkItemState>>;
  /** Maps normalized write intents to one concrete tenant state name. */
  stateNameByCanonical?: Readonly<Partial<Record<Exclude<WorkItemState, "unknown">, string>>>;
  /** Maps provider work-item type names to normalized Work SDK kinds. Keys are case-insensitive. */
  workItemTypeMap?: Readonly<Record<string, WorkItemKind>>;
  /** Maps normalized Work SDK kinds to tenant-specific work-item types for creates. */
  workItemTypeByKind?: Readonly<Partial<Record<WorkItemKind, string>>>;
}

interface AzureIdentity {
  id?: string;
  descriptor?: string;
  displayName?: string;
  uniqueName?: string;
  imageUrl?: string;
  _links?: { avatar?: { href?: string } };
}

interface AzureRelation {
  rel: string;
  url: string;
  attributes?: Record<string, unknown>;
}

interface AzureWorkItem {
  id: number;
  rev: number;
  fields: Record<string, unknown>;
  relations?: AzureRelation[];
  url?: string;
  _links?: { html?: { href?: string } };
}

interface AzureComment {
  /** The schema calls it `id`, the documented examples `commentId`. */
  id?: number;
  commentId?: number;
  text: string;
  createdBy?: AzureIdentity;
  createdDate: string;
  modifiedDate?: string;
  url?: string;
}

interface JsonPatchOperation {
  op: "add" | "remove" | "replace" | "test";
  path: string;
  value?: unknown;
}

const TYPE_FOR_KIND: Readonly<Partial<Record<WorkItemKind, string>>> = {
  issue: "Issue",
  task: "Task",
  bug: "Bug",
  story: "User Story",
  epic: "Epic",
};

const PRIORITY_TO_AZURE: Readonly<Partial<Record<WorkItemPriority, number>>> = {
  urgent: 1,
  high: 2,
  medium: 3,
  low: 4,
};

const ERROR_MAPPING = {
  label: "Azure DevOps",
  notFound: "Azure DevOps work item was not found",
  conflict: "Azure DevOps reported a revision conflict",
  retryAfterMs: azureRetryAfter,
} as const;

function field<T>(item: AzureWorkItem, name: string): T | undefined {
  return item.fields[name] as T | undefined;
}

function normalizeMap<T extends string>(defaults: Readonly<Record<string, T>>, custom?: Readonly<Record<string, T>>): Map<string, T> {
  const result = new Map(Object.entries(defaults).map(([name, value]) => [name.toLowerCase(), value]));
  for (const [name, value] of Object.entries(custom ?? {})) result.set(name.toLowerCase(), value);
  return result;
}

function identity(value: AzureIdentity): WorkUser {
  const avatarUrl = value.imageUrl ?? value._links?.avatar?.href;
  return {
    id: value.id ?? value.descriptor ?? value.uniqueName ?? value.displayName ?? "unknown",
    displayName: value.displayName ?? value.uniqueName ?? "Unknown user",
    ...(value.uniqueName ? { email: value.uniqueName } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    provider: "azure-devops",
    raw: value,
  };
}

function parentId(item: AzureWorkItem): string | undefined {
  const direct = field<number | string>(item, "System.Parent");
  if (direct !== undefined && direct !== null) return String(direct);
  const relation = item.relations?.find((entry) => entry.rel === "System.LinkTypes.Hierarchy-Reverse");
  const match = relation && /\/workItems\/(\d+)(?:\?.*)?$/i.exec(relation.url);
  return match?.[1];
}

/**
 * Batch and relation-expanded reads omit `_links`. Azure DevOps Server still
 * reports its own API URL, which shares its collection root with the web UI.
 */
function serverItemUrl(item: AzureWorkItem): string | undefined {
  const root = item.url && /^(https?:\/\/.+?)\/_apis\//i.exec(item.url)?.[1];
  return root && !/^https:\/\/dev\.azure\.com\//i.test(root) ? `${root}/_workitems/edit/${item.id}` : undefined;
}

function mapWorkItem(
  item: AzureWorkItem,
  organization: string,
  project: string,
  states: ReadonlyMap<string, WorkItemState>,
  kinds: ReadonlyMap<string, WorkItemKind>,
): WorkItem {
  requireFields("azure-devops", "Azure DevOps", item, ["id", "rev", "fields"]);
  const stateName = field<string>(item, "System.State") ?? "Unknown";
  const typeName = field<string>(item, "System.WorkItemType") ?? "Other";
  const assignedTo = field<AzureIdentity>(item, "System.AssignedTo");
  const priorityValue = Number(field<number | string>(item, "Microsoft.VSTS.Common.Priority"));
  const teamProject = field<string>(item, "System.TeamProject");
  if (!teamProject || teamProject.toLowerCase() !== project.toLowerCase()) {
    throw new WorkAuthorizationError("Azure DevOps work item is outside the configured project", {
      provider: "azure-devops",
      details: { configured: project, received: teamProject },
    });
  }
  const description = field<string>(item, "System.Description");
  const parent = parentId(item);
  const createdAt = field<string>(item, "System.CreatedDate") ?? new Date(0).toISOString();
  const updatedAt = field<string>(item, "System.ChangedDate") ?? new Date(0).toISOString();
  requireFields("azure-devops", "Azure DevOps", { createdAt, updatedAt }, ["createdAt", "updatedAt"]);
  const htmlUrl = item._links?.html?.href ?? serverItemUrl(item) ?? `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/_workitems/edit/${item.id}`;
  return {
    id: String(item.id),
    identifier: `${teamProject}#${item.id}`,
    provider: "azure-devops",
    kind: kinds.get(typeName.toLowerCase()) ?? "other",
    title: field<string>(item, "System.Title") ?? "",
    ...(description === undefined ? {} : { description }),
    state: states.get(stateName.toLowerCase()) ?? "unknown",
    stateName,
    priority: AZURE_PRIORITIES[priorityValue] ?? (Number.isFinite(priorityValue) ? "unknown" : "none"),
    ...(Number.isFinite(priorityValue) ? { priorityName: String(priorityValue) } : {}),
    url: htmlUrl,
    project: { id: teamProject, key: teamProject, name: teamProject, provider: "azure-devops" },
    assignees: assignedTo ? [identity(assignedTo)] : [],
    labels: azureTags(field(item, "System.Tags")),
    ...(parent ? { parentId: parent } : {}),
    createdAt,
    updatedAt,
    revision: String(item.rev),
    raw: item,
  };
}

function mapComment(value: AzureComment): WorkComment {
  const id = value.id ?? value.commentId;
  requireFields("azure-devops", "Azure DevOps", { id, createdDate: value.createdDate }, ["id", "createdDate"]);
  return {
    id: String(id),
    body: value.text,
    ...(value.createdBy ? { author: identity(value.createdBy) } : {}),
    createdAt: value.createdDate,
    ...(value.modifiedDate ? { updatedAt: value.modifiedDate } : {}),
    ...(value.url ? { url: value.url } : {}),
    raw: value,
  };
}

function wiql(value: string): string {
  return value.replaceAll("'", "''");
}

function cursorOffset(cursor?: string): number {
  if (!cursor) return 0;
  const match = /^azure-devops:offset:(\d+)$/.exec(cursor);
  if (!match) throw new WorkValidationError("Invalid Azure DevOps cursor", { provider: "azure-devops", details: { cursor } });
  return Number(match[1]);
}

/** Azure DevOps prefers a millisecond hint and falls back to the standard Retry-After header. */
function azureRetryAfter(response: Response): number | undefined {
  const hint = response.headers.get("x-ms-retry-after-ms")?.trim();
  if (hint && Number.isFinite(Number(hint)) && Number(hint) >= 0) return Number(hint);
  return retryAfterMs(response);
}

/** Azure answers unauthenticated requests with a 203 sign-in page instead of a 401. */
function providerError(response: Response, details: unknown): never {
  if (response.status === 203) {
    throw new WorkAuthenticationError("Azure DevOps rejected the credentials", { provider: "azure-devops", status: response.status, details });
  }
  return httpError("azure-devops", response, details, ERROR_MAPPING);
}

function parentRelationIndex(item: AzureWorkItem): number {
  return item.relations?.findIndex((relation) => relation.rel === "System.LinkTypes.Hierarchy-Reverse") ?? -1;
}

function verifyApplied(item: WorkItem, input: CreateWorkItemInput | UpdateWorkItemInput): void {
  const mismatches: Array<{ field: string; expected: unknown; actual: unknown }> = [];
  if (input.title !== undefined && item.title !== input.title) mismatches.push({ field: "title", expected: input.title, actual: item.title });
  if (input.description !== undefined && (item.description ?? null) !== input.description) mismatches.push({ field: "description", expected: input.description, actual: item.description ?? null });
  if (input.state !== undefined) {
    const requested = input.state.toLowerCase();
    const canonical = ["backlog", "unstarted", "started", "completed", "canceled", "unknown"].includes(requested);
    const actual = canonical ? item.state : item.stateName.toLowerCase();
    if (actual !== requested) mismatches.push({ field: "state", expected: input.state, actual: canonical ? item.state : item.stateName });
  }
  if (input.priority !== undefined && item.priority !== input.priority) mismatches.push({ field: "priority", expected: input.priority, actual: item.priority });
  if (input.labels !== undefined) {
    const expected = [...input.labels].sort();
    const actual = item.labels.map((label) => label.name).sort();
    // Azure tags are case-insensitive and keep the casing of the existing tag.
    if (!sameNames(expected, actual)) mismatches.push({ field: "labels", expected, actual });
  }
  if (input.parentId !== undefined && (item.parentId ?? null) !== input.parentId) mismatches.push({ field: "parentId", expected: input.parentId, actual: item.parentId ?? null });
  if (mismatches.length) throw new WorkValidationError("Azure DevOps did not preserve all requested fields", { provider: "azure-devops", details: { item: item.identifier, mismatches } });
}

export function azureDevOpsWorkAdapter(options: AzureDevOpsWorkAdapterOptions): WorkAdapter {
  const organization = requiredOption(options.organization, "organization", "azure-devops");
  const project = requiredOption(options.project, "project", "azure-devops");
  if (options.auth && !options.auth.token.trim()) throw new WorkValidationError("auth.token must not be empty", { provider: "azure-devops", details: { field: "auth.token" } });
  const fetcher = options.fetch ?? globalThis.fetch;
  const collectionBase = (options.apiBaseUrl ?? `https://dev.azure.com/${encodeURIComponent(organization)}`).replace(/\/$/, "");
  const projectBase = `${collectionBase}/${encodeURIComponent(project)}`;
  const states = normalizeMap(AZURE_STATES, options.stateMap);
  const kinds = normalizeMap(AZURE_KINDS, options.workItemTypeMap);
  const authorization = options.auth?.type === "pat"
    ? `Basic ${Buffer.from(`:${options.auth.token}`).toString("base64")}`
    : options.auth?.type === "entra" ? `Bearer ${options.auth.token}` : undefined;

  const stateForWrite = (requested: string): string => {
    const normalized = requested.toLowerCase();
    const canonical = ["backlog", "unstarted", "started", "completed", "canceled", "unknown"].includes(normalized);
    if (!canonical) {
      return [...states.keys()].find((name) => name.toLowerCase() === normalized) ?? requested;
    }
    const explicit = options.stateNameByCanonical?.[normalized as Exclude<WorkItemState, "unknown">];
    if (explicit) return explicit;
    const matches = [...states.entries()]
      .filter(([, mapped]) => mapped === normalized)
      .map(([name]) => name);
    if (matches.length === 1) return matches[0]!;
    throw new WorkValidationError(
      matches.length === 0
        ? `Azure DevOps has no state mapped to '${requested}'`
        : `Azure DevOps state '${requested}' maps to multiple provider states`,
      { provider: "azure-devops", details: { field: "state", value: requested, candidates: matches } },
    );
  };

  const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await providerFetch(fetcher, "azure-devops", "Azure DevOps", `${projectBase}${path}`, {
      ...init,
      headers: {
        accept: "application/json",
        ...(authorization ? { authorization } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
    });
    const body = await readBody(response);
    if (!response.ok || response.status === 203) providerError(response, body);
    return body as T;
  };

  const getRaw = (id: string, signal?: AbortSignal): Promise<AzureWorkItem> => request(
    `/_apis/wit/workitems/${encodeURIComponent(id)}?$expand=relations&api-version=7.1`,
    { ...(signal ? { signal } : {}) },
  );
  const get = async (id: string, signal?: AbortSignal): Promise<WorkItem> => mapWorkItem(await getRaw(id, signal), organization, project, states, kinds);
  const parentUrl = (id: string): string => `${collectionBase}/_apis/wit/workItems/${encodeURIComponent(id)}`;

  const patchFor = (input: CreateWorkItemInput | UpdateWorkItemInput, current?: AzureWorkItem, creating = false): JsonPatchOperation[] => {
    const patch: JsonPatchOperation[] = [];
    if (input.title !== undefined) patch.push({ op: "add", path: "/fields/System.Title", value: input.title });
    if (input.description !== undefined) {
      if (input.description === null) {
        if (field(current!, "System.Description") !== undefined) patch.push({ op: "remove", path: "/fields/System.Description" });
      } else patch.push({ op: "add", path: "/fields/System.Description", value: input.description });
    }
    if (input.state !== undefined) patch.push({ op: "add", path: "/fields/System.State", value: stateForWrite(input.state) });
    if (input.priority !== undefined) {
      if (input.priority === "none") {
        if (!creating && field(current!, "Microsoft.VSTS.Common.Priority") !== undefined) patch.push({ op: "remove", path: "/fields/Microsoft.VSTS.Common.Priority" });
      }
      else {
        const value = PRIORITY_TO_AZURE[input.priority];
        if (value === undefined) throw new WorkValidationError(`Azure DevOps cannot map priority '${input.priority}'`, { provider: "azure-devops", details: { field: "priority", value: input.priority } });
        patch.push({ op: "add", path: "/fields/Microsoft.VSTS.Common.Priority", value });
      }
    }
    if (input.assigneeIds !== undefined) {
      if (input.assigneeIds.length > 1) throw new WorkValidationError("Azure DevOps supports one assignee per work item", { provider: "azure-devops", details: { field: "assigneeIds" } });
      if (input.assigneeIds.length === 0) {
        if (!creating && field(current!, "System.AssignedTo") !== undefined) patch.push({ op: "remove", path: "/fields/System.AssignedTo" });
      } else patch.push({ op: "add", path: "/fields/System.AssignedTo", value: input.assigneeIds[0] });
    }
    if (input.labels !== undefined) patch.push({ op: "add", path: "/fields/System.Tags", value: input.labels.join("; ") });
    if (input.parentId !== undefined) {
      const index = current ? parentRelationIndex(current) : -1;
      if (index >= 0) patch.push({ op: "remove", path: `/relations/${index}` });
      if (input.parentId !== null) patch.push({ op: "add", path: "/relations/-", value: { rel: "System.LinkTypes.Hierarchy-Reverse", url: parentUrl(input.parentId) } });
    }
    return patch;
  };

  return {
    provider: "azure-devops",
    capabilities: Object.freeze({
      create: true, update: true, comments: true, listComments: true, labels: true, labelChanges: { ignoreCase: true }, multipleAssignees: false,
      priorities: true, parentLinks: true, states: true, customStates: true, search: true,
      optimisticConcurrency: true,
      concurrency: { update: "atomic", comment: "preflight" } as const,
    }),

    async list(input: ListWorkItemsInput = {}, callOptions): Promise<WorkPage<WorkItem>> {
      throwIfAborted(callOptions?.signal);
      if (input.project && input.project.toLowerCase() !== project.toLowerCase()) return { items: [] };
      const limit = input.limit ?? 30;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new WorkValidationError("limit must be between 1 and 100", { provider: "azure-devops" });
      const offset = cursorOffset(input.cursor);
      if (offset + limit + 1 > 20_000) throw new WorkValidationError("Azure DevOps WIQL pagination is limited to 20,000 results", { provider: "azure-devops", details: { offset, limit } });
      const predicates = ["[System.TeamProject] = @project"];
      if (input.assignee) predicates.push(`[System.AssignedTo] = '${wiql(input.assignee)}'`);
      for (const label of input.labels ?? []) predicates.push(`[System.Tags] CONTAINS '${wiql(label)}'`);
      if (input.query) predicates.push(`([System.Title] CONTAINS '${wiql(input.query)}' OR [System.Description] CONTAINS '${wiql(input.query)}')`);
      if (input.state !== undefined) {
        const requested = Array.isArray(input.state) ? input.state : [input.state];
        const names = [...states.entries()].filter(([, normalized]) => requested.includes(normalized)).map(([name]) => name);
        if (!names.length) throw new WorkUnsupportedError("No Azure DevOps state names map to the requested normalized state", { provider: "azure-devops", details: { state: requested, stateMap: options.stateMap } });
        predicates.push(`(${names.map((name) => `[System.State] = '${wiql(name)}'`).join(" OR ")})`);
      }
      const query = `SELECT [System.Id] FROM WorkItems WHERE ${predicates.join(" AND ")} ORDER BY [System.ChangedDate] DESC`;
      const result = await request<{ workItems?: Array<{ id: number }> }>(`/_apis/wit/wiql?$top=${offset + limit + 1}&api-version=7.1`, {
        method: "POST", body: JSON.stringify({ query }), ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      });
      const ids = (result.workItems ?? []).slice(offset, offset + limit + 1).map((item) => item.id);
      const hasNext = ids.length > limit;
      const pageIds = ids.slice(0, limit);
      if (!pageIds.length) return { items: [] };
      const batch = await request<{ value?: Array<AzureWorkItem | null> }>("/_apis/wit/workitemsbatch?api-version=7.1", {
        method: "POST",
        body: JSON.stringify({ ids: pageIds, $expand: "Relations", errorPolicy: "Omit" }),
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      });
      // errorPolicy "Omit" leaves null placeholders for items deleted or hidden since the WIQL query.
      const items = (batch.value ?? []).filter((item): item is AzureWorkItem => item !== null);
      return {
        items: items.map((item) => mapWorkItem(item, organization, project, states, kinds)),
        ...(hasNext ? { nextCursor: `azure-devops:offset:${offset + limit}` } : {}),
      };
    },

    get(id, callOptions) { return get(id, callOptions?.signal); },

    create(input, callOptions) {
      return trackWrites(async (send) => {
        throwIfAborted(callOptions?.signal);
        if (!input.title.trim()) throw new WorkValidationError("title must not be empty", { provider: "azure-devops" });
        if (input.project && input.project.toLowerCase() !== project.toLowerCase()) throw new WorkValidationError(`Azure DevOps adapter is configured for ${project}, not ${input.project}`, { provider: "azure-devops", details: { field: "project", configured: project, received: input.project } });
        const type = input.kind === undefined || input.kind === "other"
          ? options.defaultWorkItemType ?? "Task"
          : options.workItemTypeByKind?.[input.kind] ?? TYPE_FOR_KIND[input.kind] ?? options.defaultWorkItemType;
        if (!type) throw new WorkUnsupportedError(`Azure DevOps cannot map work item kind '${input.kind}'`, { provider: "azure-devops", details: { field: "kind", value: input.kind } });
        const raw = await send(() => request<AzureWorkItem>(`/_apis/wit/workitems/$${encodeURIComponent(type)}?$expand=relations&api-version=7.1`, {
          method: "POST",
          headers: { "content-type": "application/json-patch+json" },
          body: JSON.stringify(patchFor(input, undefined, true)),
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        }));
        const item = mapWorkItem(raw, organization, project, states, kinds);
        verifyApplied(item, input);
        return item;
      });
    },

    update(id, requested, callOptions) {
      return trackWrites(async (send) => {
        throwIfAborted(callOptions?.signal);
        const expectedRevision = callOptions?.expectedRevision === undefined ? undefined : Number(callOptions.expectedRevision);
        if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 1)) throw new WorkValidationError("expectedRevision must be an Azure DevOps revision number", { provider: "azure-devops", details: { expectedRevision: callOptions?.expectedRevision } });
        assertLabelChanges(requested, true, "azure-devops");
        if (requested.assigneeIds && requested.assigneeIds.length > 1) throw new WorkValidationError("Azure DevOps supports one assignee per work item", { provider: "azure-devops", details: { field: "assigneeIds" } });
        const current = await getRaw(id, callOptions?.signal);
        const currentItem = mapWorkItem(current, organization, project, states, kinds);
        const input = withAllLabels(requested, currentItem.labels.map((label) => label.name), true);
        const patch: JsonPatchOperation[] = [{ op: "test", path: "/fields/System.TeamProject", value: field(current, "System.TeamProject") }];
        // The complete set of labels is only right for the revision it was calculated from.
        const testedRevision = expectedRevision ?? (requested.addLabels || requested.removeLabels ? current.rev : undefined);
        if (testedRevision !== undefined) patch.push({ op: "test", path: "/rev", value: testedRevision });
        const changes = patchFor(input, current);
        patch.push(...changes);
        if (patch.every((operation) => operation.op === "test")) {
          const canBeNoOp = input.parentId !== undefined || input.description === null || input.priority === "none" || input.assigneeIds?.length === 0;
          if (!canBeNoOp) throw new WorkValidationError("Update must contain at least one changed field", { provider: "azure-devops" });
          if (callOptions?.expectedRevision !== undefined && String(current.rev) !== callOptions.expectedRevision) {
            throw new WorkConflictError("Azure DevOps work item changed before the no-op update", { provider: "azure-devops", details: { expected: callOptions.expectedRevision, actual: String(current.rev) } });
          }
          verifyApplied(currentItem, input);
          return currentItem;
        }
        const raw = await send(() => request<AzureWorkItem>(`/_apis/wit/workitems/${encodeURIComponent(id)}?$expand=relations&api-version=7.1`, {
          method: "PATCH",
          headers: { "content-type": "application/json-patch+json" },
          body: JSON.stringify(patch),
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        }));
        const item = mapWorkItem(raw, organization, project, states, kinds);
        verifyApplied(item, input);
        return item;
      });
    },

    addComment(id, input: AddCommentInput, callOptions) {
      return trackWrites(async (send) => {
        throwIfAborted(callOptions?.signal);
        if (!input.body.trim()) throw new WorkValidationError("body must not be empty", { provider: "azure-devops" });
        mapWorkItem(await getRaw(id, callOptions?.signal), organization, project, states, kinds);
        const comment = await send(() => request<AzureComment>(`/_apis/wit/workItems/${encodeURIComponent(id)}/comments?format=markdown&api-version=7.1-preview.4`, {
          method: "POST", body: JSON.stringify({ text: input.body }), ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        }));
        return mapComment(comment);
      });
    },

    async listComments(id, input: ListCommentsInput = {}, callOptions): Promise<WorkPage<WorkComment>> {
      throwIfAborted(callOptions?.signal);
      const params = new URLSearchParams({ $top: String(pageLimit(input.limit, 30, "azure-devops")), order: "desc", "api-version": "7.1-preview.4" });
      if (input.cursor) params.set("continuationToken", input.cursor);
      mapWorkItem(await getRaw(id, callOptions?.signal), organization, project, states, kinds);
      const page = await request<{ comments: AzureComment[]; continuationToken?: string }>(`/_apis/wit/workItems/${encodeURIComponent(id)}/comments?${params}`, {
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      });
      return {
        items: requireList("azure-devops", "Azure DevOps", page?.comments).map(mapComment),
        ...(page.continuationToken ? { nextCursor: page.continuationToken } : {}),
      };
    },
  };
}

/** Concise alias matching the other provider entry points. */
export const azureDevOps = azureDevOpsWorkAdapter;
