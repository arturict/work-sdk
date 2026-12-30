import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WorkAuthenticationError, WorkValidationError } from "../src/errors.js";
import {
  parseUnverifiedWebhook, receiveWebhook, verifyWebhook,
  type WebhookProvider, type WebhookRequest, type WebhookSource,
} from "../src/webhooks.js";

// The payloads are shortened versions of the examples in each provider's documentation, not recorded deliveries.

const secret = "It's a Secret to Everybody";
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const at = (time = NOW): { now: () => Date } => ({ now: () => new Date(time) });
const hex = (body: string, key = secret, algorithm = "sha256"): string => createHmac(algorithm, key).update(body).digest("hex");
const parse = (provider: WebhookProvider, payload: unknown, headers: Record<string, string> = {}) =>
  parseUnverifiedWebhook(provider, { headers, body: JSON.stringify(payload) });
const verify = (source: WebhookSource, request: WebhookRequest, time = NOW) => () => verifyWebhook(source, request, at(time));

describe("published signature vectors", () => {
  it("accepts the GitHub vector", () => {
    const headers = { "X-Hub-Signature-256": "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17" };
    expect(verifyWebhook({ provider: "github", secret }, { headers, body: "Hello, World!" }))
      .toEqual({ method: "signature", bodySigned: true, timestampSigned: false });
  });

  it("accepts the Jira vector", () => {
    const headers = { "X-Hub-Signature": "sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9" };
    expect(verifyWebhook({ provider: "jira", secret }, { headers, body: "Hello World!" }))
      .toEqual({ method: "signature", bodySigned: true, timestampSigned: false });
  });

  it("accepts the Standard Webhooks vector that GitLab signing tokens follow", () => {
    const headers = {
      "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
      "webhook-timestamp": "1614265330",
      "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    };
    const source = { provider: "gitlab", signingToken: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" } as const;
    expect(verifyWebhook(source, { headers, body: '{"test": 2432232314}' }, at(1_614_265_330_000)))
      .toEqual({ method: "signature", bodySigned: true, timestampSigned: true });
  });
});

describe("request handling", () => {
  const body = '{"text":"Grüezi"}';
  const source = { provider: "github", secret } as const;

  it("reads Headers, plain records in any case, and byte bodies", () => {
    const value = `sha256=${hex(body)}`;
    for (const headers of [new Headers({ "x-hub-signature-256": value }), { "X-HUB-Signature-256": value }, { "x-hub-signature-256": [value] }]) {
      expect(verify(source, { headers, body })).not.toThrow();
      expect(verify(source, { headers, body: new TextEncoder().encode(body) })).not.toThrow();
    }
  });

  it("explains that a parsed body cannot be verified", () => {
    expect(verify(source, { headers: {}, body: JSON.parse(body) as string })).toThrow(/raw webhook body/);
  });

  it.each([
    ["a missing header", {}],
    ["a changed body", { "x-hub-signature-256": `sha256=${hex(`${body} `)}` }],
    ["another secret", { "x-hub-signature-256": `sha256=${hex(body, "other")}` }],
    ["a short signature", { "x-hub-signature-256": `sha256=${hex(body).slice(0, 10)}` }],
    ["a long signature", { "x-hub-signature-256": `sha256=${hex(body)}00` }],
    ["a signature that is not hex", { "x-hub-signature-256": `sha256=${"zz".repeat(32)}` }],
    ["an empty signature", { "x-hub-signature-256": "sha256=" }],
    ["the old SHA-1 header", { "x-hub-signature": `sha1=${hex(body, secret, "sha1")}` }],
  ])("rejects %s without revealing the secret", (_name, headers) => {
    let error: unknown;
    try { verifyWebhook(source, { headers, body }); } catch (cause) { error = cause; }
    expect(error).toBeInstanceOf(WorkAuthenticationError);
    expect(JSON.stringify(error) + String(error)).not.toContain(secret);
  });

  it("treats a missing secret as a configuration error, even with a matching signature", () => {
    const unset = undefined as unknown as string;
    const sources: WebhookSource[] = [
      { provider: "github", secret: "" }, { provider: "github", secret: unset }, { provider: "jira", secret: " " },
      { provider: "linear", secret: "" }, { provider: "gitlab" }, { provider: "gitlab", signingToken: "" },
      { provider: "gitlab", signingToken: "whsec_" }, { provider: "gitlab", signingToken: "not base64!" }, { provider: "gitlab", secretToken: "" },
      { provider: "azure-devops" }, { provider: "azure-devops", basicAuth: { username: "hook", password: "" } },
      { provider: "azure-devops", header: { name: "x-key", value: "" } }, { provider: "azure-devops", header: { name: "", value: "key" } },
      { provider: "other" } as unknown as WebhookSource,
    ];
    const signature = hex(body, "");
    const headers = { "x-hub-signature-256": `sha256=${signature}`, "x-hub-signature": `sha256=${signature}`, "linear-signature": signature, authorization: "Basic aG9vazo=" };
    for (const entry of sources) expect(verify(entry, { headers, body }), JSON.stringify(entry)).toThrow(WorkValidationError);
  });

  it("rejects a verified body that is not a JSON object", () => {
    for (const text of ["nope", "[]", "null"]) {
      expect(() => receiveWebhook(source, { headers: { "x-hub-signature-256": `sha256=${hex(text)}` }, body: text })).toThrow(WorkValidationError);
    }
  });

  it("verifies before it parses", () => {
    expect(() => receiveWebhook(source, { headers: {}, body: "nope" })).toThrow(WorkAuthenticationError);
  });
});

describe("github", () => {
  const issue = {
    number: 42, title: "Login fails", body: "Steps", state: "open", state_reason: null, html_url: "https://github.com/acme/web/issues/42",
    type: { name: "Bug" }, labels: [{ id: 7, name: "auth", color: "ff0000" }], assignees: [{ login: "mona", avatar_url: "https://a.test/m" }],
    created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-30T11:59:00Z",
  };
  const base = { issue, repository: { full_name: "acme/web", name: "web" }, sender: { login: "octo" } };

  it("normalizes an edited issue with its previous title", () => {
    const body = JSON.stringify({ ...base, action: "edited", changes: { title: { from: "Login broken" } } });
    const headers = { "x-hub-signature-256": `sha256=${hex(body)}`, "x-github-event": "issues", "x-github-delivery": "d-1" };
    const event = receiveWebhook({ provider: "github", secret }, { headers, body })!;
    expect(event).toMatchObject({
      provider: "github", type: "item.updated", action: "edited", deliveryId: "d-1", actor: { id: "octo", handle: "octo" },
      item: {
        id: "42", identifier: "acme/web#42", provider: "github", kind: "bug", title: "Login fails", state: "unstarted",
        labels: [{ id: "7", name: "auth", color: "ff0000" }], assignees: [{ id: "mona" }], project: { id: "acme/web" },
      },
      changes: [{ field: "title", before: "Login broken", after: "Login fails" }],
      verification: { bodySigned: true, timestampSigned: false },
    });
    // GitHub sends no event time, so none is invented.
    expect(event).not.toHaveProperty("occurredAt");
    expect(event).not.toHaveProperty("comment");
    expect(event.raw).toEqual(JSON.parse(body));
  });

  it.each([["opened", "item.created"], ["deleted", "item.deleted"], ["closed", "item.updated"], ["transferred", "item.updated"]])("maps %s to %s", (action, type) => {
    expect(parse("github", { ...base, action }, { "x-github-event": "issues" })).toMatchObject({ type, action, changes: [] });
  });

  it("normalizes comments and ignores pull requests and other events", () => {
    const comment = { id: 9, body: "New", user: { login: "mona" }, html_url: "https://github.com/acme/web/issues/42#issuecomment-9" };
    const headers = { "x-github-event": "issue_comment" };
    const payload = { ...base, action: "edited", comment, changes: { body: { from: "Old" } } };
    expect(parse("github", payload, headers)).toMatchObject({
      type: "comment.updated", comment: { id: "9", body: "New", author: { id: "mona" } }, changes: [{ field: "comment", before: "Old", after: "New" }],
    });
    expect(parse("github", { ...payload, action: "constructor" }, headers)).toMatchObject({ type: "comment.updated" });
    expect(parse("github", { ...payload, issue: { ...issue, pull_request: {} } }, headers)).toBeUndefined();
    expect(parse("github", { ...base, action: "x" }, { "x-github-event": "sub_issues" })).toBeUndefined();
    expect(parse("github", { zen: "Keep it logically awesome." }, { "x-github-event": "ping" })).toBeUndefined();
  });
});

describe("gitlab", () => {
  const key = Buffer.from("0123456789abcdef0123456789abcdef");
  const signingToken = `whsec_${key.toString("base64")}`;
  const payload = {
    object_kind: "issue", event_type: "issue", user: { id: 1, name: "Administrator", username: "root" },
    project: { id: 5, path_with_namespace: "acme/web" },
    object_attributes: {
      id: 301, iid: 23, title: "New API", description: "Create it", state: "opened", action: "update", type: "Issue", assignee_ids: [51],
      url: "https://gitlab.com/acme/web/-/issues/23", created_at: "2013-12-03 17:15:43 UTC", updated_at: "2013-12-03T17:15:43Z",
      labels: [{ id: 206, title: "API", color: "#ffffff" }],
    },
    assignees: [{ name: "User1", username: "user1" }],
    changes: {
      updated_at: { previous: "a", current: "b" }, state_id: { previous: 2, current: 1 },
      labels: { previous: [{ id: 206, title: "API" }], current: [{ id: 205, title: "Platform" }] },
    },
  };
  const signed = (body: string, timestamp = NOW / 1_000, id = "evt-1"): Record<string, string> => ({
    "webhook-id": id, "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,b3RoZXI= v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`,
  });

  it("normalizes an update, verified through any of several signatures", () => {
    const body = JSON.stringify(payload);
    expect(receiveWebhook({ provider: "gitlab", signingToken }, { headers: signed(body), body }, at())).toMatchObject({
      type: "item.updated", action: "update", deliveryId: "evt-1", actor: { id: "1", handle: "root" },
      item: {
        id: "23", identifier: "acme/web#23", kind: "issue", state: "unstarted", labels: [{ name: "API" }],
        assignees: [{ id: "51", handle: "user1" }], createdAt: "2013-12-03T17:15:43.000Z",
      },
      changes: [{ field: "state", before: "closed", after: "opened" }, { field: "labels", before: ["API"], after: ["Platform"] }],
      verification: { method: "signature", bodySigned: true, timestampSigned: true },
    });
  });

  it("does not guess which person belongs to which id", () => {
    const attributes = { ...payload.object_attributes, assignee_ids: [51, 52] };
    const people = [{ name: "User2", username: "user2" }, { name: "User1", username: "user1" }];
    expect(parse("gitlab", { ...payload, object_attributes: attributes, assignees: people })!.item.assignees)
      .toEqual([{ id: "51", displayName: "51", provider: "gitlab" }, { id: "52", displayName: "52", provider: "gitlab" }]);
  });

  it("rejects old, future, altered, and unsigned requests", () => {
    const body = JSON.stringify(payload);
    const source = { provider: "gitlab", signingToken } as const;
    const seconds = NOW / 1_000;
    expect(verify(source, { headers: signed(body, seconds - 299), body })).not.toThrow();
    expect(verify(source, { headers: signed(body, seconds - 301), body })).toThrow(/timestamp/);
    expect(verify(source, { headers: signed(body, seconds + 301), body })).toThrow(/timestamp/);
    expect(verify({ ...source, toleranceMs: Number.NaN }, { headers: signed(body), body })).toThrow(/timestamp/);
    expect(verify(source, { headers: { ...signed(body), "webhook-id": "evt-2" }, body })).toThrow(/does not match/);
    expect(verify(source, { headers: { ...signed(body), "webhook-timestamp": String(seconds - 1) }, body })).toThrow(/does not match/);
    expect(verify(source, { headers: { "x-gitlab-token": signingToken }, body })).toThrow(/headers are missing/);
  });

  it("reports the secret token as a credential, and never falls back when a signature is present", () => {
    const body = JSON.stringify(payload);
    const both = { provider: "gitlab", signingToken, secretToken: "shared" } as const;
    const token = { "x-gitlab-token": "shared" };
    expect(verifyWebhook({ provider: "gitlab", secretToken: "shared" }, { headers: token, body }))
      .toEqual({ method: "shared-credential", bodySigned: false, timestampSigned: false });
    expect(verifyWebhook(both, { headers: token, body }).bodySigned).toBe(false);
    expect(verifyWebhook(both, { headers: { ...token, ...signed(body) }, body }, at()).bodySigned).toBe(true);
    expect(verify(both, { headers: { ...token, ...signed(body), "webhook-signature": "v1,wrong" }, body })).toThrow(WorkAuthenticationError);
    expect(verify(both, { headers: { "x-gitlab-token": "share" }, body })).toThrow(WorkAuthenticationError);
    expect(verify(both, { headers: {}, body })).toThrow(WorkAuthenticationError);
  });

  it("maps creation, tasks, and issue notes, and ignores epics and other notes", () => {
    const { object_attributes: attributes } = payload;
    expect(parse("gitlab", { ...payload, object_attributes: { ...attributes, action: "open" } })).toMatchObject({ type: "item.created" });
    expect(parse("gitlab", { ...payload, object_kind: "work_item", object_attributes: { ...attributes, type: "Task" } })).toMatchObject({ item: { kind: "task" } });
    const note = {
      object_kind: "note", user: payload.user, project: payload.project, issue: { id: 301, iid: 23, title: "New API", state: "closed" },
      object_attributes: { id: 1241, note: "Hello", noteable_type: "Issue", action: "create", url: "https://gitlab.com/acme/web/-/issues/23#note_1241" },
    };
    expect(parse("gitlab", note)).toMatchObject({ type: "comment.created", item: { id: "23", state: "completed" }, comment: { id: "1241", body: "Hello", author: { id: "1" } } });
    expect(parse("gitlab", { ...note, issue: undefined, merge_request: { iid: 1 } })).toBeUndefined();
    expect(parse("gitlab", { ...payload, object_kind: "work_item", project: undefined })).toBeUndefined();
    expect(parse("gitlab", { object_kind: "push", project: payload.project })).toBeUndefined();
  });
});

describe("linear", () => {
  const issue = {
    id: "uuid-1", identifier: "ENG-7", title: "Crash", description: "On start", priority: 2, url: "https://linear.app/acme/issue/ENG-7",
    stateId: "s-2", state: { id: "s-2", name: "In Progress", type: "started" }, labels: [{ id: "l-1", name: "Bug", color: "#f00" }], labelIds: ["l-1"],
    assigneeId: "u-2", assignee: { id: "u-2", name: "Ada" }, team: { id: "t-1", key: "ENG", name: "Engineering" },
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-30T11:59:59.000Z",
  };
  const payload = {
    action: "update", type: "Issue", actor: { id: "u-1", type: "user", name: "Grace", email: "grace@example.com" }, createdAt: "2026-12-30T11:59:59.000Z",
    data: issue, url: issue.url, updatedFrom: { updatedAt: "x", stateId: "s-1", priority: 0, assigneeId: null }, webhookTimestamp: NOW, webhookId: "w-1",
  };
  const source = { provider: "linear", secret } as const;
  const request = (value: unknown): WebhookRequest => {
    const body = JSON.stringify(value);
    return { body, headers: { "linear-signature": hex(body), "linear-delivery": "d-1" } };
  };

  it("normalizes an update and reports the previous values as Linear sends them", () => {
    expect(receiveWebhook(source, request(payload), at())).toMatchObject({
      type: "item.updated", action: "update", deliveryId: "d-1", occurredAt: "2026-12-30T11:59:59.000Z", actor: { id: "u-1", displayName: "Grace" },
      item: { id: "uuid-1", identifier: "ENG-7", state: "started", stateName: "In Progress", priority: "high", assignees: [{ id: "u-2" }], project: { id: "t-1", key: "ENG" } },
      changes: [
        { field: "state", before: "s-1", after: "s-2" }, { field: "priority", before: "none", after: "high" },
        { field: "assigneeIds", before: [], after: ["u-2"] },
      ],
      verification: { method: "signature", bodySigned: true, timestampSigned: true },
    });
  });

  it("uses only the signed timestamp to reject repeated requests", () => {
    const sent = request(payload);
    expect(verify(source, sent, NOW + 59_000)).not.toThrow();
    expect(verify(source, sent, NOW + 61_000)).toThrow(/timestamp/);
    expect(verify(source, { ...sent, headers: { ...sent.headers, "linear-timestamp": String(NOW + 61_000) } }, NOW + 61_000)).toThrow(/timestamp/);
    for (const webhookTimestamp of [undefined, null, "soon"]) expect(verify(source, request({ ...payload, webhookTimestamp }))).toThrow(/timestamp/);
    expect(verify(source, { ...sent, headers: {} })).toThrow(/signature/);
  });

  it("maps comments and removal, and ignores other models", () => {
    const data = { id: "c-1", body: "Hi", issueId: "uuid-1", issue: { id: "uuid-1", identifier: "ENG-7", title: "Crash" }, user: { id: "u-1", name: "Grace" } };
    expect(parse("linear", { action: "create", type: "Comment", data })).toMatchObject({
      type: "comment.created", item: { id: "uuid-1", identifier: "ENG-7" }, comment: { id: "c-1", body: "Hi", author: { id: "u-1" } },
    });
    expect(parse("linear", { action: "create", type: "Comment", data })!.item).not.toHaveProperty("state");
    expect(parse("linear", { action: "remove", type: "Issue", data: issue })).toMatchObject({ type: "item.deleted" });
    expect(parse("linear", { action: "create", type: "Comment", data: { id: "c-2", documentContentId: "x" } })).toBeUndefined();
    expect(parse("linear", { action: "update", type: "Project", data: { id: "p-1" } })).toBeUndefined();
  });
});

describe("jira", () => {
  const issue = {
    id: "10002", key: "WEB-3", self: "https://acme.atlassian.net/rest/api/2/issue/10002",
    fields: {
      summary: "Broken link", description: "h1. Steps", issuetype: { name: "Bug", subtask: false }, project: { id: "1", key: "WEB", name: "Web" },
      status: { name: "In Progress", statusCategory: { key: "indeterminate" } }, priority: { name: "High" }, labels: ["seo"], assignee: null,
      created: "2026-12-01T00:00:00.000+0000", updated: "2026-12-30T11:59:00.000+0000",
    },
  };
  const payload = {
    timestamp: NOW, webhookEvent: "jira:issue_updated", issue_event_type_name: "issue_generic", issue, user: { accountId: "a-1", displayName: "Ada" },
    changelog: { id: "1", items: [
      { field: "status", from: "1", fromString: "To Do", to: "3", toString: "In Progress" }, { field: "assignee", from: "a-2", fromString: "Bob", to: null, toString: null },
      { field: "labels", from: null, fromString: "", to: null, toString: "seo web" }, { field: "Rank", from: "", fromString: "" },
    ] as unknown[] },
  };

  it("normalizes an update and its changelog", () => {
    const body = JSON.stringify(payload);
    const headers = { "x-hub-signature": `sha256=${hex(body)}`, "x-atlassian-webhook-identifier": "w-1" };
    const event = receiveWebhook({ provider: "jira", secret }, { headers, body })!;
    expect(event).toMatchObject({
      type: "item.updated", action: "jira:issue_updated", deliveryId: "w-1", occurredAt: "2026-12-30T12:00:00.000Z", actor: { id: "a-1" },
      item: { id: "WEB-3", kind: "bug", state: "started", priority: "high", assignees: [], labels: [{ name: "seo" }], url: "https://acme.atlassian.net/browse/WEB-3" },
    });
    expect(event.changes).toEqual([
      { field: "state", before: "To Do", after: "In Progress" }, { field: "assigneeIds", before: ["a-2"], after: [] },
      { field: "labels", before: [], after: ["seo", "web"] }, { field: "Rank", before: "", after: undefined },
    ]);
  });

  it("accepts the stronger algorithms and rejects weak or unknown ones", () => {
    const body = JSON.stringify(payload);
    const check = (method: string, algorithm = method) => verify({ provider: "jira", secret }, { body, headers: { "x-hub-signature": `${method}=${hex(body, secret, algorithm)}` } });
    for (const method of ["sha256", "sha384", "sha512"]) expect(check(method)).not.toThrow();
    for (const method of ["sha1", "md5"]) expect(check(method)).toThrow(/unsupported algorithm/);
    expect(check("sha512", "sha256")).toThrow(/does not match/);
    expect(verify({ provider: "jira", secret }, { body, headers: { authorization: "Bearer a.b.c" } })).toThrow(WorkAuthenticationError);
  });

  it("maps comments and deletion, and ignores other events", () => {
    const comment = { id: "77", body: "Hi", author: { accountId: "a-1", displayName: "Ada" } };
    expect(parse("jira", { webhookEvent: "comment_created", issue: { id: "10002", key: "WEB-3" }, comment })).toMatchObject({
      type: "comment.created", item: { id: "WEB-3" }, comment: { id: "77", body: "Hi" }, actor: { id: "a-1" },
    });
    expect(parse("jira", { webhookEvent: "jira:issue_deleted", issue })).toMatchObject({ type: "item.deleted" });
    expect(parse("jira", { webhookEvent: "sprint_started", sprint: { id: 1 } })).toBeUndefined();
  });
});

describe("azure-devops", () => {
  const fields = {
    "System.TeamProject": "Fabrikam", "System.WorkItemType": "Product Backlog Item", "System.State": "New", "System.Title": "Some great idea",
    "System.Tags": "ux; web", "System.AssignedTo": "Jamal Hartnett <jamal@example.com>", "System.ChangedBy": "Jamal Hartnett", "Microsoft.VSTS.Common.Priority": 2,
  };
  const created = { id: "n-1", eventType: "workitem.created", createdDate: "2026-12-30T11:59:00.000Z", resource: { id: 5, rev: 1, fields, _links: { html: { href: "https://dev.azure.com/f/5" } } } };

  it("states that nothing is signed", () => {
    const body = JSON.stringify(created);
    const source = { provider: "azure-devops", basicAuth: { username: "hook", password: "p:w" }, header: { name: "X-Hook-Key", value: "key" } } as const;
    const authorization = `Basic ${Buffer.from("hook:p:w").toString("base64")}`;
    const event = receiveWebhook(source, { headers: { authorization, "x-hook-key": "key" }, body })!;
    expect(event.verification).toEqual({ method: "shared-credential", bodySigned: false, timestampSigned: false });
    expect(event).toMatchObject({
      type: "item.created", deliveryId: "n-1", occurredAt: "2026-12-30T11:59:00.000Z",
      item: {
        id: "5", identifier: "Fabrikam#5", kind: "story", state: "unstarted", priority: "high", labels: [{ name: "ux" }, { name: "web" }],
        assignees: [{ id: "jamal@example.com", displayName: "Jamal Hartnett" }], url: "https://dev.azure.com/f/5",
      },
    });
    for (const headers of [{}, { authorization }, { "x-hook-key": "key" }, { authorization: "Basic aG9vazpubw==", "x-hook-key": "key" }]) {
      expect(verify(source, { headers, body })).toThrow(WorkAuthenticationError);
    }
  });

  it("takes the work item id of an update, not the id of the update", () => {
    const resource = {
      id: 2, workItemId: 5, rev: 2, revisedBy: { displayName: "Jamal Hartnett", uniqueName: "jamal@example.com" },
      fields: { "System.Rev": { oldValue: 1, newValue: 2 }, "System.State": { oldValue: "New", newValue: "Approved" }, "Custom.Risk": { newValue: "Low" } },
      revision: { id: 5, rev: 2, fields: { ...fields, "System.State": "Approved" } },
    };
    expect(parse("azure-devops", { ...created, eventType: "workitem.updated", resource })).toMatchObject({
      type: "item.updated", actor: { id: "jamal@example.com" }, item: { id: "5", stateName: "Approved" },
      changes: [{ field: "state", before: "New", after: "Approved" }, { field: "Custom.Risk", before: undefined, after: "Low" }],
    });
  });

  it("maps comments, deletion, and restoring, and works with minimal details", () => {
    const commented = { ...created, eventType: "workitem.commented", resource: { ...created.resource, fields: { ...fields, "System.History": "Looks good" }, commentVersionRef: { commentId: 12 } } };
    expect(parse("azure-devops", commented)).toMatchObject({ type: "comment.created", comment: { id: "12", body: "Looks good", author: { displayName: "Jamal Hartnett" } } });
    expect(parse("azure-devops", { ...created, eventType: "workitem.restored" })).toMatchObject({ type: "item.restored" });
    expect(parse("azure-devops", { ...created, eventType: "workitem.deleted", resource: { id: 5 } })!.item).toEqual({ id: "5", identifier: "5", provider: "azure-devops" });
    expect(() => parse("azure-devops", { ...created, resource: null })).toThrow(/which item/);
    expect(parse("azure-devops", { eventType: "git.push" })).toBeUndefined();
  });
});
