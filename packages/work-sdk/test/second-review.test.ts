import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { azureDevOpsWorkAdapter } from "../src/azure-devops.js";
import { ConfigError, connect, itemId } from "../src/cli/connection.js";
import { EXIT } from "../src/cli/failure.js";
import { runCli } from "../src/cli/run.js";
import { createWorkClient } from "../src/client.js";
import { WorkAmbiguousCommitError, WorkError, WorkValidationError } from "../src/errors.js";
import { githubWorkAdapter } from "../src/github.js";
import { gitlabWorkAdapter } from "../src/gitlab.js";
import type { WorkFetch } from "../src/http.js";
import type { WorkAdapter, WorkComment } from "../src/index.js";
import { jiraWorkAdapter } from "../src/jira.js";
import { linearWorkAdapter } from "../src/linear.js";
import { MemoryIdempotencyStore } from "../src/store.js";
import { memoryWorkAdapter, workCommentFixture, workItemFixture } from "../src/testing.js";
import { ME, signed } from "./signed.js";

// Each block reproduces one finding of the second independent review.

const DATE = "2026-01-01T00:00:00Z";
const reply = (value: unknown, status = 200) => Response.json(value, { status });
const caught = (promise: Promise<unknown>): Promise<WorkError> => promise.then(() => { throw new Error("expected a failure"); }, (error: WorkError) => error);
const connectAll = (fetch: WorkFetch, url = "https://tracker.test"): WorkAdapter[] => [
  githubWorkAdapter({ owner: "a", repo: "b", apiBaseUrl: url, fetch }),
  gitlabWorkAdapter({ project: "a/b", apiBaseUrl: url, fetch }),
  linearWorkAdapter({ apiKey: "not-real", endpoint: url, fetch }),
  jiraWorkAdapter({ baseUrl: url, fetch }),
  azureDevOpsWorkAdapter({ organization: "a", project: "b", fetch: (input, init) => fetch(url === "https://tracker.test" ? input : url, init) }),
];

let state: string;
beforeEach(() => { state = mkdtempSync(join(tmpdir(), "work-sdk-review-")); });
afterEach(() => { rmSync(state, { recursive: true, force: true }); });

async function cli(argv: string[], env: Record<string, string>, fetch: WorkFetch) {
  const out: string[] = [];
  const code = await runCli([...argv, "--json"], { env: { WORK_SDK_STATE_DIR: state, ...env }, fetch, stdout: (value) => out.push(value), stderr: () => {}, readStdin: async () => "" });
  return { code, data: JSON.parse(out.join("\n")) as Record<string, any> };
}

describe("a redirected write (2)", () => {
  let server: Server;
  let posts = 0;
  beforeEach(async () => {
    posts = 0;
    server = createServer((request, response) => {
      if (request.method === "POST") { posts++; response.writeHead(303, { location: "/gone" }); } else response.writeHead(404);
      response.end("{}");
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  });
  afterEach(() => { server.closeAllConnections(); server.close(); });

  it("is unknown for every provider, not the 404 of the page behind it", async () => {
    const item = { id: 1, rev: 1, fields: { "System.TeamProject": "b" } };
    const fetch: WorkFetch = async (url, init) => init?.method === "POST" ? globalThis.fetch(url, init) : reply(item);
    const adapters = connectAll(fetch, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    for (const adapter of adapters) {
      expect(await caught(adapter.addComment("1", { body: "Hi" }))).toMatchObject({ code: "provider", notApplied: false, message: expect.stringContaining("redirected") });
    }
    expect(posts).toBe(adapters.length);
  });

  it("is also recognized when a custom fetch has followed it or a browser hides it", async () => {
    for (const change of [{ redirected: true }, { type: "opaqueredirect", status: 0 }]) {
      const answer = Object.defineProperties(reply({}, 404), Object.fromEntries(Object.entries(change).map(([name, value]) => [name, { value }])));
      expect((await caught(connectAll(async () => answer)[0]!.addComment("1", { body: "Hi" }))).notApplied).toBe(false);
    }
  });

  it("does not affect reads", async () => {
    const fetch = vi.fn<WorkFetch>(async () => reply({ number: 1, title: "One", state: "open", created_at: DATE, updated_at: DATE }));
    await connectAll(fetch)[0]!.get("1");
    expect(fetch.mock.calls[0]![1]).not.toHaveProperty("redirect");
  });
});

it.each([408, 500, 503])("trusts the status %i more than a GraphQL refusal (2)", async (status) => {
  const adapter = linearWorkAdapter({ apiKey: "not-real", fetch: async () => reply({ errors: [{ message: "No", extensions: { code: "BAD_USER_INPUT" }, path: ["commentCreate"] }] }, status) });
  expect((await caught(adapter.addComment("1", { body: "Hi" }))).notApplied).toBe(false);
});

describe("a keyed update without changes (3)", () => {
  const env = { GITHUB_REPOSITORY: "a/b", GITHUB_TOKEN: "not-real" };
  const command = ["update", "1", "--title", "T", "--yes", "--idempotency-key", "k"];
  const tracker = () => {
    const issue = { number: 1, title: "T", state: "open", created_at: DATE, updated_at: DATE };
    const control = { issue, writes: 0, lose: false };
    const fetch: WorkFetch = async (_url, init) => {
      if (init?.method === "PATCH") {
        control.writes++;
        Object.assign(issue, JSON.parse(String(init.body)));
        if (control.lose) throw new TypeError("socket closed");
      }
      return reply(issue);
    };
    return { control, fetch };
  };

  it("does not undo a later edit when it is repeated", async () => {
    const { control, fetch } = tracker();
    expect((await cli(command, env, fetch)).data.status).toBe("unchanged");
    control.issue.title = "By a person";
    expect((await cli(command, env, fetch))).toMatchObject({ code: EXIT.done, data: { status: "replayed" } });
    expect(control).toMatchObject({ writes: 0, issue: { title: "By a person" } });
  });

  it("remembers nothing for a preview", async () => {
    const { control, fetch } = tracker();
    expect((await cli([...command, "--dry-run"], env, fetch)).data.status).toBe("unchanged");
    control.issue.title = "Other";
    expect((await cli(command, env, fetch)).data.status).toBe("committed");
  });

  it("settles an unknown update whose values are all there", async () => {
    const { control, fetch } = tracker();
    control.issue.title = "Old";
    control.lose = true;
    expect((await cli(command, env, fetch)).code).toBe(EXIT.ambiguous);
    control.lose = false;
    expect((await cli(command, env, fetch))).toMatchObject({ code: EXIT.done, data: { status: "unchanged" } });
    control.issue.title = "By a person";
    expect((await cli(command, env, fetch)).data.status).toBe("replayed");
    expect(control.writes).toBe(1);
  });
});

describe("a GitLab project (4)", () => {
  const env = { GITLAB_PROJECT: "a/b", GITLAB_TOKEN: "not-real" };

  it("is configured by its path, so that it has one scope and foreign identifiers are recognized", () => {
    expect(() => connect({ ...env, GITLAB_PROJECT: "42" })).toThrow(ConfigError);
    expect(() => connect({ ...env, GITLAB_PROJECT: "42" })).toThrow("group/project");
    expect(() => itemId(connect(env), "unrelated/project#1")).toThrow(WorkValidationError);
    expect(itemId(connect(env), "A/B#1")).toBe("1");
  });
});

describe("reconciling (5)", () => {
  const lost = async (body: string, found: Array<Partial<WorkComment>>, adapt = (adapter: WorkAdapter) => signed(adapter)) => {
    const now = () => new Date("2026-01-02T00:00:00Z");
    const base = memoryWorkAdapter({ items: [workItemFixture({ id: "1", updatedAt: DATE })] });
    const comments: WorkComment[] = [];
    const work = createWorkClient({ now, adapter: adapt({ ...base, addComment: async () => { throw new Error("socket closed"); }, listComments: async () => ({ items: comments }) }) });
    const plan = await work.prepareComment("1", { body }, { checkDuplicates: true });
    await expect(work.commit(plan, { idempotencyKey: "k" })).rejects.toBeInstanceOf(WorkAmbiguousCommitError);
    comments.push(...found.map((comment, index) => workCommentFixture({ id: `c${index}`, createdAt: "2026-01-02T00:00:00Z", ...comment })));
    const result = await work.reconcileComment(plan, { idempotencyKey: "k" });
    const settled = await work.commit(plan, { idempotencyKey: "k" }).then((receipt) => receipt.comment.id, (error: WorkError) => error.code);
    return { result, settled };
  };
  const other = { id: "other", displayName: "Other", provider: "memory" as const };

  it("accepts the exact text of the own account", async () => {
    expect(await lost("a\nb", [{ body: "a\r\nb\n" }])).toMatchObject({ result: { status: "applied" }, settled: "c0" });
  });

  it.each([
    ["somebody else posted the same text", "Hi", { body: "Hi", author: other }],
    ["the text is only similar", "calc(a\\+b)", { body: "calc(a+b)" }],
    ["the comment is older than the plan", "Hi", { body: "Hi", createdAt: "2025-01-01T00:00:00Z" }],
  ])("stays unknown and shows the candidates when %s", async (_name, body, comment) => {
    expect(await lost(body, [comment])).toMatchObject({ result: { status: "unknown", candidates: [{ id: "c0" }] }, settled: "ambiguous" });
  });

  it.each([["is not offered", undefined], ["may not be read", async () => { throw new Error("403"); }]])("stays unknown when the own account %s", async (_name, currentUserId) => {
    const adapt = (adapter: WorkAdapter): WorkAdapter => {
      const { currentUserId: _own, ...rest } = signed(adapter);
      return { ...rest, ...(currentUserId ? { currentUserId } : {}) };
    };
    expect(await lost("Hi", [{ body: "Hi", author: { ...other, id: ME } }], adapt)).toMatchObject({ result: { status: "unknown" }, settled: "ambiguous" });
  });

  it("asks four providers for the own account in the form that comments use", async () => {
    const fetch: WorkFetch = async (url) => reply(String(url).endsWith("/myself") ? { accountId: "jira-me" } : { login: "github-me", id: 7, data: { viewer: { id: "linear-me" } } });
    const ids = await Promise.all(connectAll(fetch).map((adapter) => adapter.currentUserId?.()));
    expect(ids).toEqual(["github-me", "7", "linear-me", "jira-me", undefined]);
  });
});

it.each(["throws", "rejects"])("reports an unknown outcome when the store %s after the write (6)", async (how) => {
  const inner = new MemoryIdempotencyStore();
  const fail = (): Promise<void> => { const error = Object.assign(new Error("disk full"), { code: "ENOSPC" }); if (how === "throws") throw error; return Promise.reject(error); };
  const adapter = memoryWorkAdapter({ items: [workItemFixture({ id: "1" })] });
  const work = createWorkClient({ adapter, idempotencyStore: { acquire: (...args) => inner.acquire(...args), complete: fail, abandon: fail } });
  const error = await caught(work.commit(await work.prepareComment("1", { body: "Hi" }), { idempotencyKey: "k" }));
  expect(error).toBeInstanceOf(WorkAmbiguousCommitError);
  expect(error).toMatchObject({ cause: { code: "ENOSPC" }, details: { result: { comment: { body: "Hi" } } } });
});

it("tells API addresses apart by scheme and path, but not by the case of the host (11)", async () => {
  const plan = async (url: string) => (await cli(["create", "--title", "New"], { GITHUB_REPOSITORY: "a/b", GITHUB_TOKEN: "not-real", GITHUB_API_URL: url }, async () => reply({}))).data.plan;
  const codes = await Promise.all(["https://example.test/A", "https://example.test/a", "http://example.test/a", "https://EXAMPLE.test:443/a/"].map(plan));
  expect(new Set(codes).size).toBe(3);
  expect(codes[3]).toBe(codes[1]);
});

describe("malformed values in a successful answer (12)", () => {
  const good = { id: 5, number: 1, created_at: DATE, updated_at: DATE, body: "Hi" };

  it.each([[{ id: {} }], [{ id: "" }], [{ id: null }], [{ id: true }], [{ created_at: "invalid" }], [{ created_at: 5 }]])("do not become a receipt: %j", async (change) => {
    const [github, gitlab] = connectAll(async () => reply({ ...good, ...change }, 201));
    for (const adapter of [github!, gitlab!]) expect(await caught(adapter.addComment("1", { body: "Hi" }))).toMatchObject({ code: "provider", notApplied: false });
  });

  it("are refused by every provider", async () => {
    const wrong = { id: {}, createdAt: "x", created: "x", createdDate: "x" };
    for (const adapter of connectAll(async () => reply({ ...wrong, data: { commentCreate: { success: true, comment: wrong } } }))) {
      expect((await caught(adapter.addComment("1", { body: "Hi" }))).message).toContain("valid");
    }
    const item = { iid: 1, number: 1, title: "One", state: "open", id: 1, rev: 1, key: "A-1", identifier: "A-1", created_at: DATE, updated_at: "x", createdAt: DATE, updatedAt: "x" };
    const fields = { "System.TeamProject": "b", "System.ChangedDate": "x", created: DATE, updated: "x" };
    for (const adapter of connectAll(async () => reply({ ...item, fields, data: { issue: item } }))) expect((await caught(adapter.get("1"))).message).toContain("valid updated");
  });
});

it("does not claim to know what GitLab would run", async () => {
  const error = await caught(connectAll(async () => reply({}))[1]!.addComment("1", { body: "The probe is:\n/health" }));
  expect(error).toBeInstanceOf(WorkValidationError);
  expect(error.message).toContain("may read as a quick action");
});
