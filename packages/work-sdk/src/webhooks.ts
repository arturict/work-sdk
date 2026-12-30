import { Buffer } from "node:buffer";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { WorkAuthenticationError, WorkError, WorkValidationError } from "./errors.js";
import { withoutUndefined } from "./internal.js";
import {
  AZURE_KINDS, AZURE_PRIORITIES, AZURE_STATES, azureTags, githubItemState, githubKind, gitlabKind, gitlabState,
  jiraKind, jiraPriority, jiraState, linearPriority, linearState,
} from "./mapping.js";
import type { WorkComment, WorkItem, WorkUser } from "./types.js";

export type WebhookProvider = "github" | "gitlab" | "linear" | "jira" | "azure-devops";

export type WebhookHeaders = Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface WebhookRequest {
  headers: WebhookHeaders;
  /** The body exactly as received. A parsed and re-serialized body has a different signature. */
  body: string | Uint8Array;
}

/** What the provider sends as proof, and the secret to check it with. */
export type WebhookSource =
  /** The webhook secret, checked against `X-Hub-Signature-256`. */
  | { provider: "github"; secret: string }
  /**
   * `signingToken` (`whsec_…`, GitLab 19.0 and later) checks a signature over id, timestamp, and body.
   * `secretToken` only compares the `X-Gitlab-Token` header, which signs nothing. With both, a request
   * that carries a signature must have a valid one, and only unsigned requests fall back to the token.
   */
  | { provider: "gitlab"; signingToken?: string; secretToken?: string; toleranceMs?: number }
  /** The signing secret of the webhook, checked against `Linear-Signature`. */
  | { provider: "linear"; secret: string; toleranceMs?: number }
  /** The secret of an admin webhook, checked against `X-Hub-Signature`. App webhooks, which send a JWT, are not supported. */
  | { provider: "jira"; secret: string }
  /** Azure DevOps signs nothing. This compares the credentials configured in the service hook. */
  | { provider: "azure-devops"; basicAuth?: { username: string; password: string }; header?: { name: string; value: string } };

/** States exactly what was proven, because the five providers prove different things. */
export interface WebhookVerification {
  method: "signature" | "shared-credential";
  /** False means that only the sender knew a credential; the body itself is protected by HTTPS alone. */
  bodySigned: boolean;
  /** True means that an old request cannot be sent again after the tolerance has passed. */
  timestampSigned: boolean;
}

export type WebhookEventType =
  | "item.created" | "item.updated" | "item.deleted" | "item.restored"
  | "comment.created" | "comment.updated" | "comment.deleted";

/** The fields a payload carried. There is no `revision`: read the item before preparing a write. */
export type WebhookWorkItem = Pick<WorkItem, "id" | "identifier" | "provider"> &
  Partial<Omit<WorkItem, "id" | "identifier" | "provider" | "revision" | "raw">>;

export type WebhookComment = Partial<Omit<WorkComment, "raw">>;

export interface WebhookChange {
  /** The Work SDK field name when there is one, otherwise the name the provider uses. */
  field: string;
  before: unknown;
  after: unknown;
}

export interface UnverifiedWebhookEvent {
  provider: WebhookProvider;
  type: WebhookEventType;
  /** The provider's own name, for example `labeled`, `reopen`, or `jira:issue_updated`. */
  action: string;
  /** The provider's id for this delivery, for logs and for skipping retries. Usually an unsigned header, so not proof against replay. */
  deliveryId?: string;
  /** Only set when the payload says when the event happened. */
  occurredAt?: string;
  actor?: WorkUser;
  item: WebhookWorkItem;
  comment?: WebhookComment;
  /** Only what the provider reported; an empty list does not mean that nothing changed. */
  changes: WebhookChange[];
  raw: unknown;
}

export interface WorkWebhookEvent extends UnverifiedWebhookEvent {
  verification: WebhookVerification;
}

/** Payloads are checked where a field is used. Everything in them is optional from our point of view. */
type Json = Record<string, any>;

const MINUTE = 60_000;

function header(headers: WebhookHeaders, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name)?.trim() || undefined;
  const wanted = name.toLowerCase();
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)?.[1] as string | readonly string[] | undefined;
  return (typeof entry === "string" ? entry : entry?.join(", "))?.trim() || undefined;
}

function bytes(body: WebhookRequest["body"]): Uint8Array {
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return body;
  throw new WorkValidationError("Pass the raw webhook body as a string or bytes, not a parsed object", { details: { field: "body" } });
}

/** An empty secret would accept signatures that anyone can compute, so it is a configuration error. */
function configured(value: string | undefined, field: string, provider: WebhookProvider): string {
  if (typeof value !== "string" || !value.trim()) throw new WorkValidationError(`${field} must not be empty`, { provider, details: { field } });
  return value;
}

function rejected(provider: WebhookProvider, reason: string): never {
  throw new WorkAuthenticationError(`The ${provider} webhook was rejected: ${reason}`, { provider });
}

/** Compares in constant time. Hashing first gives both sides the same length without revealing it. */
function sameText(left: string, right: string): boolean {
  const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(left), digest(right));
}

function checkHexSignature(provider: WebhookProvider, algorithm: string, secret: string, body: Uint8Array, signature: string): void {
  const expected = createHmac(algorithm, secret).update(body).digest();
  const valid = /^[0-9a-f]+$/i.test(signature) && signature.length === expected.length * 2
    && timingSafeEqual(Buffer.from(signature, "hex"), expected);
  if (!valid) rejected(provider, "the signature does not match");
}

function checkAge(provider: WebhookProvider, sentAt: number, toleranceMs: number, now: number): void {
  // Written so that an invalid tolerance rejects instead of accepting everything.
  if (!(Math.abs(now - sentAt) <= toleranceMs)) rejected(provider, "the timestamp is missing or too old");
}

const SIGNED: WebhookVerification = { method: "signature", bodySigned: true, timestampSigned: false };
const SIGNED_WITH_TIME: WebhookVerification = { method: "signature", bodySigned: true, timestampSigned: true };
const CREDENTIAL: WebhookVerification = { method: "shared-credential", bodySigned: false, timestampSigned: false };

function gitlabKey(signingToken: string): Buffer {
  const encoded = configured(signingToken, "signingToken", "gitlab").trim().replace(/^whsec_/, "");
  const key = Buffer.from(encoded, "base64");
  if (!key.length || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new WorkValidationError("signingToken must be the whsec_ value that GitLab generated", { provider: "gitlab", details: { field: "signingToken" } });
  }
  return key;
}

/**
 * Throws `WorkAuthenticationError` unless the request carries valid proof, and returns what that proof covers.
 * A missing or empty secret throws `WorkValidationError`, so a forgotten variable never accepts everything.
 */
export function verifyWebhook(source: WebhookSource, request: WebhookRequest, options: { now?: () => Date } = {}): WebhookVerification {
  const body = bytes(request.body);
  const now = (options.now?.() ?? new Date()).getTime();
  const get = (name: string): string | undefined => header(request.headers, name);

  switch (source.provider) {
    case "github": {
      const secret = configured(source.secret, "secret", "github");
      const [method, signature] = split(get("x-hub-signature-256"));
      if (method !== "sha256") rejected("github", "X-Hub-Signature-256 is missing");
      checkHexSignature("github", "sha256", secret, body, signature);
      return { ...SIGNED };
    }
    case "jira": {
      const secret = configured(source.secret, "secret", "jira");
      const [method, signature] = split(get("x-hub-signature"));
      // The header names its own algorithm, so weak ones must not be accepted.
      if (!["sha256", "sha384", "sha512"].includes(method)) rejected("jira", "X-Hub-Signature is missing or uses an unsupported algorithm");
      checkHexSignature("jira", method, secret, body, signature);
      return { ...SIGNED };
    }
    case "linear": {
      const secret = configured(source.secret, "secret", "linear");
      checkHexSignature("linear", "sha256", secret, body, get("linear-signature") ?? "");
      // The timestamp header is not signed, but the copy in the body is.
      checkAge("linear", Number(parse("linear", body).webhookTimestamp ?? Number.NaN), source.toleranceMs ?? MINUTE, now);
      return { ...SIGNED_WITH_TIME };
    }
    case "gitlab": {
      if (source.signingToken === undefined && source.secretToken === undefined) configured(undefined, "signingToken or secretToken", "gitlab");
      const key = source.signingToken === undefined ? undefined : gitlabKey(source.signingToken);
      const token = source.secretToken === undefined ? undefined : configured(source.secretToken, "secretToken", "gitlab");
      const signatures = get("webhook-signature");
      if (key && (signatures !== undefined || token === undefined)) {
        const id = get("webhook-id");
        const timestamp = get("webhook-timestamp");
        if (!signatures || !id || !timestamp) rejected("gitlab", "the signature headers are missing");
        const digest = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest("base64");
        if (!signatures.split(/\s+/).some((signature) => sameText(signature, `v1,${digest}`))) rejected("gitlab", "the signature does not match");
        checkAge("gitlab", Number(timestamp) * 1_000, source.toleranceMs ?? 5 * MINUTE, now);
        return { ...SIGNED_WITH_TIME };
      }
      if (!sameText(get("x-gitlab-token") ?? "", token!)) rejected("gitlab", "X-Gitlab-Token does not match");
      return { ...CREDENTIAL };
    }
    case "azure-devops": {
      const { basicAuth, header: custom } = source;
      if (!basicAuth && !custom) configured(undefined, "basicAuth or header", "azure-devops");
      if (basicAuth) {
        const password = configured(basicAuth.password, "basicAuth.password", "azure-devops");
        const expected = `Basic ${Buffer.from(`${basicAuth.username ?? ""}:${password}`, "utf8").toString("base64")}`;
        if (!sameText((get("authorization") ?? "").replace(/^basic\s+/i, "Basic "), expected)) rejected("azure-devops", "the basic authentication does not match");
      }
      if (custom) {
        const value = configured(custom.value, "header.value", "azure-devops").trim();
        if (!sameText(get(configured(custom.name, "header.name", "azure-devops")) ?? "", value)) rejected("azure-devops", "the configured header does not match");
      }
      return { ...CREDENTIAL };
    }
    default:
      throw new WorkValidationError(`Unknown webhook provider: ${String((source as { provider?: unknown }).provider)}`);
  }
}

function split(signature: string | undefined): [method: string, value: string] {
  const index = signature?.indexOf("=") ?? -1;
  return index < 0 ? ["", ""] : [signature!.slice(0, index).toLowerCase(), signature!.slice(index + 1)];
}

function parse(provider: WebhookProvider, body: Uint8Array): Json {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch (cause) {
    throw new WorkValidationError(`The ${provider} webhook body is not JSON`, { provider, cause });
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new WorkValidationError(`The ${provider} webhook body is not a JSON object`, { provider });
  }
  return payload;
}

/** Payload text can be any key, including ones every object inherits, such as "constructor". */
const lookup = <T>(map: Readonly<Record<string, T>>, key: unknown): T | undefined => (Object.hasOwn(map, String(key)) ? map[String(key)] : undefined);
const array = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((entry) => typeof entry === "object" && entry !== null) : []);
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const id = (value: unknown): string | undefined => (typeof value === "string" && value ? value : typeof value === "number" ? String(value) : undefined);

function iso(value: unknown): string | undefined {
  const date = typeof value === "string" || typeof value === "number" ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

type Draft = Pick<UnverifiedWebhookEvent, "type" | "action"> & {
  [K in "deliveryId" | "occurredAt" | "actor"]?: UnverifiedWebhookEvent[K] | undefined;
} & {
  comment?: { [K in keyof WebhookComment]?: WebhookComment[K] | undefined } | undefined;
  changes?: WebhookChange[];
  item: { [K in keyof WebhookWorkItem]?: WebhookWorkItem[K] | undefined };
};

const verbs = { created: "created", edited: "updated", deleted: "deleted" } as const;

function github(payload: Json, get: (name: string) => string | undefined): Draft | undefined {
  const { issue, comment, repository } = payload;
  const action = text(payload.action);
  // Pull requests share the issue events, but they are not work items here.
  if (!issue || !action || issue.pull_request) return undefined;
  const event = get("x-github-event") ?? (comment ? "issue_comment" : "issues");
  let type: WebhookEventType;
  if (event === "issues") type = action === "opened" ? "item.created" : action === "deleted" ? "item.deleted" : "item.updated";
  else if (event === "issue_comment" && comment) type = `comment.${lookup(verbs, action) ?? "updated"}`;
  else return undefined;
  const user = (value: Json | null | undefined): WorkUser | undefined =>
    value?.login ? { id: value.login, handle: value.login, displayName: value.login, ...(value.avatar_url ? { avatarUrl: value.avatar_url } : {}), provider: "github" } : undefined;
  const fullName = text(repository?.full_name);
  const names: Record<string, string> = { title: "title", body: comment ? "comment" : "description" };
  return {
    type,
    action,
    deliveryId: get("x-github-delivery"),
    actor: user(payload.sender),
    item: {
      id: id(issue.number),
      identifier: fullName ? `${fullName}#${issue.number}` : undefined,
      kind: githubKind(issue),
      title: text(issue.title),
      description: text(issue.body),
      state: githubItemState(issue as { state: string }),
      stateName: text(issue.state_reason) ?? text(issue.state),
      url: text(issue.html_url),
      project: fullName ? { id: fullName, key: repository.name, name: repository.name, provider: "github" } : undefined,
      assignees: array(issue.assignees).map(user).filter((entry) => entry !== undefined),
      labels: array(issue.labels).map((label) => withoutUndefined({ id: id(label.id), name: String(label.name), color: text(label.color) }) as { name: string }),
      createdAt: text(issue.created_at),
      updatedAt: text(issue.updated_at),
    },
    comment: comment && {
      id: id(comment.id), body: text(comment.body), author: user(comment.user),
      createdAt: text(comment.created_at), updatedAt: text(comment.updated_at), url: text(comment.html_url),
    },
    changes: Object.entries((payload.changes ?? {}) as Json).filter(([field]) => lookup(names, field)).map(([field, change]) => ({
      field: lookup(names, field)!, before: change?.from, after: (comment ?? issue)[field],
    })),
  };
}

function gitlab(payload: Json, get: (name: string) => string | undefined): Draft | undefined {
  const attributes = payload.object_attributes as Json | undefined;
  const note = payload.object_kind === "note";
  const issue = (note ? payload.issue : attributes) as Json | undefined;
  const path = text(payload.project?.path_with_namespace);
  // Epics belong to a group and have no project, and notes also exist on merge requests, commits, and snippets.
  if (!attributes || !issue || !path || !(note || payload.object_kind === "issue" || payload.object_kind === "work_item")) return undefined;
  const action = text(attributes.action) ?? (note ? "create" : "update");
  const type: WebhookEventType = note
    ? action === "create" ? "comment.created" : "comment.updated"
    : action === "open" ? "item.created" : "item.updated";
  const user = (value: Json | null | undefined): WorkUser | undefined => value && id(value.id)
    ? { id: id(value.id)!, displayName: text(value.name) ?? id(value.id)!, ...(value.username ? { handle: value.username } : {}), ...(value.avatar_url ? { avatarUrl: value.avatar_url } : {}), provider: "gitlab" }
    : undefined;
  // The people in `assignees` may lack ids, and then only a single one can be matched with certainty.
  const people = array(payload.assignees);
  const person = (reference: unknown, count: number): Json | undefined =>
    people.find((entry) => id(entry.id) === id(reference)) ?? (count === 1 && people.length === 1 && people[0]!.id === undefined ? people[0] : undefined);
  const ids = Array.isArray(issue.assignee_ids) ? issue.assignee_ids as unknown[] : undefined;
  const labels = (value: unknown): string[] => array(value).map((label) => String(label.title));
  const names: Record<string, string> = { state_id: "state", assignees: "assigneeIds" };
  const value = (field: string, entry: unknown): unknown => field === "labels" ? labels(entry)
    : field === "assignees" ? array(entry).map((assignee) => id(assignee.id) ?? assignee.username)
      : field === "state_id" ? lookup({ 1: "opened", 2: "closed" }, entry) ?? entry
        : entry;
  return {
    type,
    action,
    deliveryId: get("webhook-id") ?? get("idempotency-key") ?? get("x-gitlab-event-uuid"),
    actor: user(payload.user),
    item: {
      id: id(issue.iid),
      identifier: `${path}#${issue.iid}`,
      kind: gitlabKind(issue.type ? { issue_type: String(issue.type).toLowerCase() } : {}),
      title: text(issue.title),
      description: text(issue.description),
      state: issue.state ? gitlabState(issue as { state: string }) : undefined,
      stateName: text(issue.state),
      url: text(issue.url),
      project: { id: String(payload.project.id), key: path, name: path.split("/").at(-1)!, provider: "gitlab" },
      assignees: ids?.map((entry) => user({ ...person(entry, ids.length), id: entry })!),
      labels: Array.isArray(issue.labels) ? labels(issue.labels).map((name) => ({ name })) : undefined,
      // Some GitLab payloads write "2017-09-15 16:50:55 UTC" where the API returns ISO dates.
      createdAt: iso(issue.created_at),
      updatedAt: iso(issue.updated_at),
    },
    comment: note ? {
      id: id(attributes.id), body: text(attributes.note), author: user(payload.user),
      createdAt: iso(attributes.created_at), updatedAt: iso(attributes.updated_at), url: text(attributes.url),
    } : undefined,
    changes: Object.entries((payload.changes ?? {}) as Json).filter(([field]) => !["updated_at", "updated_by_id"].includes(field)).map(([field, change]) => ({
      field: lookup(names, field) ?? field, before: value(field, change?.previous), after: value(field, change?.current),
    })),
  };
}

function linear(payload: Json, get: (name: string) => string | undefined): Draft | undefined {
  const data = payload.data as Json | undefined;
  const verb = lookup({ create: "created", update: "updated", remove: "deleted" } as const, payload.action);
  const comment = payload.type === "Comment";
  const issue = (comment ? data?.issue ?? (data?.issueId ? { id: data.issueId } : undefined) : data) as Json | undefined;
  // Comments also exist on documents and project updates.
  if (!data || !issue || !verb || !(comment || payload.type === "Issue")) return undefined;
  const user = (value: Json | null | undefined): WorkUser | undefined => value?.id
    ? { id: value.id, displayName: text(value.name) ?? value.id, ...(value.email ? { email: value.email } : {}), ...(value.avatarUrl ? { avatarUrl: value.avatarUrl } : {}), provider: "linear" }
    : undefined;
  const container = (issue.project ?? issue.team) as Json | undefined;
  const names: Record<string, string> = { stateId: "state", assigneeId: "assigneeIds", labelIds: "labels", body: "comment" };
  const value = (field: string, entry: unknown): unknown => field === "priority" ? linearPriority(entry as number)
    : field === "assigneeId" ? (entry ? [entry] : [])
      : entry;
  return {
    type: `${comment ? "comment" : "item"}.${verb}`,
    action: payload.action,
    deliveryId: get("linear-delivery"),
    occurredAt: iso(payload.createdAt),
    actor: user(payload.actor),
    item: {
      id: id(issue.id),
      identifier: text(issue.identifier) ?? id(issue.id),
      title: text(issue.title),
      url: text(issue.url) ?? (comment ? undefined : text(payload.url)),
      project: container?.id ? { id: container.id, ...(container.key ? { key: container.key } : {}), name: container.name, provider: "linear" } : undefined,
      ...(comment ? {} : {
        kind: issue.parentId ? "subtask" as const : "issue" as const,
        description: text(issue.description),
        state: issue.state ? linearState(issue.state as { type: string }) : undefined,
        stateName: text(issue.state?.name),
        priority: typeof issue.priority === "number" ? linearPriority(issue.priority) : undefined,
        assignees: issue.assigneeId === undefined && issue.assignee === undefined ? undefined : [user(issue.assignee ?? { id: issue.assigneeId })].filter((entry) => entry !== undefined),
        labels: Array.isArray(issue.labels) ? array(issue.labels).map((label) => ({ id: label.id, name: label.name, ...(label.color ? { color: label.color } : {}) })) : undefined,
        parentId: text(issue.parentId),
        createdAt: text(issue.createdAt),
        updatedAt: text(issue.updatedAt),
      }),
    },
    comment: comment ? {
      id: id(data.id), body: text(data.body), author: user(data.user ?? (data.userId ? { id: data.userId } : undefined)),
      createdAt: text(data.createdAt), updatedAt: text(data.updatedAt), url: text(payload.url),
    } : undefined,
    changes: Object.entries((payload.updatedFrom ?? {}) as Json).filter(([field]) => field !== "updatedAt").map(([field, before]) => ({
      field: lookup(names, field) ?? field, before: value(field, before), after: value(field, data[field]),
    })),
  };
}

function jira(payload: Json, get: (name: string) => string | undefined): Draft | undefined {
  const { issue, comment } = payload;
  const action = text(payload.webhookEvent) ?? "";
  const [, subject, verb] = /^(?:jira:)?(issue|comment)_(created|updated|deleted)$/.exec(action) ?? [];
  if (!issue || !verb || (subject === "comment" && !comment)) return undefined;
  const user = (value: Json | null | undefined): WorkUser | undefined => value?.accountId
    ? { id: value.accountId, displayName: text(value.displayName) ?? value.accountId, ...(value.avatarUrls?.["48x48"] ? { avatarUrl: value.avatarUrls["48x48"] } : {}), provider: "jira" }
    : undefined;
  const fields = (issue.fields ?? {}) as Json;
  const site = /^(https:\/\/[^/]+)\/rest\//.exec(text(issue.self) ?? "")?.[1];
  const names: Record<string, string> = { summary: "title", status: "state", assignee: "assigneeIds", parent: "parentId" };
  const value = (change: Json, side: "from" | "to"): unknown => {
    // Every object inherits a toString function, so only an own property is the reported value.
    const shown = Object.hasOwn(change, `${side}String`) ? change[`${side}String`] as unknown : undefined;
    if (change.field === "labels") return String(shown ?? "").split(" ").filter(Boolean);
    if (change.field === "assignee") return change[side] ? [change[side]] : [];
    return shown ?? undefined;
  };
  return {
    type: `${subject === "comment" ? "comment" : "item"}.${verb as "created"}`,
    action,
    deliveryId: get("x-atlassian-webhook-identifier"),
    occurredAt: iso(payload.timestamp),
    actor: user(payload.user) ?? user(comment?.updateAuthor) ?? user(comment?.author),
    item: {
      id: text(issue.key),
      identifier: text(issue.key),
      kind: fields.issuetype ? jiraKind({ fields }) : undefined,
      title: text(fields.summary),
      // Webhooks carry wiki markup here, while reading the issue returns text converted from its document format.
      description: text(fields.description),
      state: fields.status ? jiraState({ fields }) : undefined,
      stateName: text(fields.status?.name),
      priority: fields.priority === undefined ? undefined : jiraPriority(fields.priority as { name: string } | null),
      priorityName: text(fields.priority?.name),
      url: site && issue.key ? `${site}/browse/${encodeURIComponent(issue.key)}` : undefined,
      project: fields.project ? { id: fields.project.id, key: fields.project.key, name: fields.project.name, provider: "jira" } : undefined,
      assignees: fields.assignee === undefined ? undefined : [user(fields.assignee)].filter((entry) => entry !== undefined),
      labels: Array.isArray(fields.labels) ? fields.labels.map((name: unknown) => ({ name: String(name) })) : undefined,
      parentId: text(fields.parent?.key),
      createdAt: text(fields.created),
      updatedAt: text(fields.updated),
    },
    comment: subject === "comment" ? {
      id: id(comment.id), body: text(comment.body), author: user(comment.author),
      createdAt: text(comment.created), updatedAt: text(comment.updated),
    } : undefined,
    changes: array(payload.changelog?.items).map((change) => ({
      field: lookup(names, change.field) ?? String(change.field), before: value(change, "from"), after: value(change, "to"),
    })),
  };
}

function azure(payload: Json): Draft | undefined {
  const action = text(payload.eventType) ?? "";
  const type = lookup<WebhookEventType>({
    "workitem.created": "item.created", "workitem.updated": "item.updated", "workitem.deleted": "item.deleted",
    "workitem.restored": "item.restored", "workitem.commented": "comment.created",
  }, action);
  if (!type) return undefined;
  const resource = (payload.resource ?? {}) as Json;
  // An update describes the change itself: its own id is not the work item, and fields hold old and new values.
  const itemId = id(resource.workItemId) ?? id(resource.id);
  const delta = resource.workItemId !== undefined;
  const fields = ((delta ? resource.revision?.fields : resource.fields) ?? {}) as Json;
  const user = (value: unknown): WorkUser | undefined => {
    if (typeof value === "string" && value) {
      const [, name, email] = /^(.*?)\s*<([^<>]+)>$/.exec(value) ?? [];
      return { id: email ?? value, displayName: name || value, ...(email?.includes("@") ? { email } : {}), provider: "azure-devops" };
    }
    const identity = value as Json | null | undefined;
    const reference = id(identity?.uniqueName) ?? id(identity?.id);
    return reference ? { id: reference, displayName: text(identity!.displayName) ?? reference, ...(identity!.uniqueName ? { email: identity!.uniqueName } : {}), provider: "azure-devops" } : undefined;
  };
  const project = text(fields["System.TeamProject"]);
  const stateName = text(fields["System.State"]);
  const kind = text(fields["System.WorkItemType"]);
  const priority = fields["Microsoft.VSTS.Common.Priority"] as number | undefined;
  const names: Record<string, string> = {
    "System.Title": "title", "System.Description": "description", "System.State": "state", "System.Tags": "labels",
    "System.AssignedTo": "assigneeIds", "Microsoft.VSTS.Common.Priority": "priority", "System.Parent": "parentId",
  };
  const value = (field: string, entry: unknown): unknown => field === "System.Tags" ? azureTags(entry).map((tag) => tag.name)
    : field === "System.AssignedTo" ? [user(entry)?.id].filter((reference) => reference !== undefined)
      : field === "Microsoft.VSTS.Common.Priority" ? AZURE_PRIORITIES[Number(entry)] ?? entry
        : entry;
  const bookkeeping = ["System.Rev", "System.AuthorizedDate", "System.RevisedDate", "System.ChangedDate", "System.ChangedBy", "System.Watermark", "System.AuthorizedAs", "System.PersonId"];
  return {
    type,
    action,
    deliveryId: id(payload.id),
    occurredAt: iso(payload.createdDate),
    actor: user(resource.revisedBy) ?? user(fields["System.ChangedBy"]),
    item: {
      id: itemId,
      identifier: project ? `${project}#${itemId}` : itemId,
      kind: kind === undefined ? undefined : lookup(AZURE_KINDS, kind.toLowerCase()) ?? "other",
      title: text(fields["System.Title"]),
      description: text(fields["System.Description"]),
      state: stateName === undefined ? undefined : lookup(AZURE_STATES, stateName.toLowerCase()) ?? "unknown",
      stateName,
      priority: priority === undefined ? undefined : AZURE_PRIORITIES[priority] ?? "unknown",
      url: text(resource._links?.html?.href),
      project: project ? { id: project, key: project, name: project, provider: "azure-devops" } : undefined,
      // Azure DevOps leaves empty fields out, so a missing assignee is only known when other fields are present.
      assignees: project ? [user(fields["System.AssignedTo"])].filter((entry) => entry !== undefined) : undefined,
      labels: project ? azureTags(fields["System.Tags"]) : undefined,
      parentId: id(fields["System.Parent"]),
      createdAt: text(fields["System.CreatedDate"]),
      updatedAt: text(fields["System.ChangedDate"]),
    },
    comment: type === "comment.created" ? {
      id: id(resource.commentVersionRef?.commentId), body: text(fields["System.History"]), author: user(fields["System.ChangedBy"]),
    } : undefined,
    changes: delta
      ? Object.entries((resource.fields ?? {}) as Json).filter(([field]) => !bookkeeping.includes(field)).map(([field, change]) => ({
          field: lookup(names, field) ?? field, before: value(field, change?.oldValue), after: value(field, change?.newValue),
        }))
      : [],
  };
}

/**
 * Normalizes a payload without checking where it came from. Use it only behind something that already
 * verified the request, such as an API gateway; otherwise use `receiveWebhook`.
 */
export function parseUnverifiedWebhook(provider: WebhookProvider, request: WebhookRequest): UnverifiedWebhookEvent | undefined {
  const normalize = lookup<typeof github>({ github, gitlab, linear, jira, "azure-devops": azure }, provider);
  if (!normalize) throw new WorkValidationError(`Unknown webhook provider: ${String(provider)}`);
  const payload = parse(provider, bytes(request.body));
  let draft: Draft | undefined;
  try {
    draft = normalize(payload, (name) => header(request.headers, name));
  } catch (cause) {
    // Normalizers rely on the documented shape, so a payload that breaks it ends in a native error.
    if (cause instanceof WorkError) throw cause;
    throw new WorkValidationError(`The ${provider} webhook payload is malformed`, { provider, cause });
  }
  if (!draft) return undefined;
  if (!draft.item.id || !draft.item.identifier) {
    throw new WorkValidationError(`The ${provider} webhook does not say which item it is about`, { provider, details: { action: draft.action } });
  }
  return {
    ...withoutUndefined(draft),
    provider,
    item: withoutUndefined({ ...draft.item, provider }) as WebhookWorkItem,
    ...(draft.comment ? { comment: withoutUndefined(draft.comment) } : {}),
    changes: draft.changes ?? [],
    raw: payload,
  } as UnverifiedWebhookEvent;
}

/**
 * Verifies a request and normalizes it. Returns `undefined` for a genuine request about something else,
 * such as a pull request or a sprint; answer those with a 2xx status as well, or the provider retries.
 */
export function receiveWebhook(source: WebhookSource, request: WebhookRequest, options: { now?: () => Date } = {}): WorkWebhookEvent | undefined {
  const verification = verifyWebhook(source, request, options);
  const event = parseUnverifiedWebhook(source.provider, request);
  return event && { ...event, verification };
}
