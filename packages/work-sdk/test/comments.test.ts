import { describe, expect, it, vi } from "vitest";
import { azureDevOpsWorkAdapter } from "../src/azure-devops.js";
import { createWorkClient } from "../src/client.js";
import { WorkNotFoundError, WorkUnsupportedError, WorkValidationError } from "../src/errors.js";
import { githubWorkAdapter } from "../src/github.js";
import { gitlabWorkAdapter } from "../src/gitlab.js";
import type { WorkFetch } from "../src/http.js";
import type { WorkAdapter } from "../src/index.js";
import { jiraWorkAdapter } from "../src/jira.js";
import { linearWorkAdapter } from "../src/linear.js";
import { memoryWorkAdapter, workItemFixture } from "../src/testing.js";

// The answers below follow the published schemas of each provider. No real account was used.

const reply = (value: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json", ...headers } });
const date = (day: number) => `2026-01-0${day}T00:00:00Z`;
const bodies = (page: { items: Array<{ body: string }> }) => page.items.map((comment) => comment.body);

describe("GitHub", () => {
  /** Serves comments the way GitHub does: oldest first, with Link headers. */
  function server(count: number) {
    const all = Array.from({ length: count }, (_, index) => ({ id: index + 1, body: `#${index + 1}`, created_at: date(1), html_url: `https://github.com/acme/web/issues/1#issuecomment-${index + 1}`, user: { id: 1, login: "sam" } }));
    const fetch = vi.fn<WorkFetch>(async (input) => {
      const { searchParams: query } = new URL(String(input));
      const [size, page] = [Number(query.get("per_page")), Number(query.get("page"))];
      const last = Math.ceil(count / size);
      const link = page < last ? `<https://api.github.com/x?per_page=${size}&page=${page + 1}>; rel="next", <https://api.github.com/x?per_page=${size}&page=${last}>; rel="last"` : "";
      return reply(all.slice((page - 1) * size, page * size), link ? { link } : {});
    });
    return { fetch, adapter: githubWorkAdapter({ owner: "acme", repo: "web", fetch }) };
  }

  it("starts at the last page and walks back to the first comment", async () => {
    const { adapter, fetch } = server(5);
    const first = await adapter.listComments!("1", { limit: 2 });
    expect(bodies(first)).toEqual(["#5"]);
    // The page size belongs to the cursor, so another limit cannot skip comments.
    const second = await adapter.listComments!("1", { limit: 50, cursor: first.nextCursor! });
    expect(bodies(second)).toEqual(["#4", "#3"]);
    const third = await adapter.listComments!("1", { cursor: second.nextCursor! });
    expect(bodies(third)).toEqual(["#2", "#1"]);
    expect(third.nextCursor).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("needs one request for a short thread", async () => {
    const { adapter, fetch } = server(2);
    expect(await adapter.listComments!("1")).toMatchObject({ items: [{ id: "2", author: { id: "sam" }, url: expect.stringContaining("issuecomment-2") }, { id: "1" }] });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

it("reads GitLab notes newest first without system notes", async () => {
  const fetch = vi.fn<WorkFetch>(async () => reply([
    { id: 3, body: "New", created_at: date(3), author: { id: 1, username: "sam" } },
    { id: 2, body: "changed the description", created_at: date(2), system: true },
    { id: 1, body: "Old", created_at: date(1) },
  ], { "x-next-page": "2" }));
  const adapter = gitlabWorkAdapter({ project: "acme/web", fetch });
  const page = await adapter.listComments!("7", { limit: 3 });
  expect(bodies(page)).toEqual(["New", "Old"]);
  expect(page.nextCursor).toBe("gitlab:comments:2");
  await adapter.listComments!("7", { cursor: page.nextCursor! });
  const [first, second] = fetch.mock.calls.map(([url]) => new URL(String(url)));
  expect(first!.pathname).toBe("/api/v4/projects/acme%2Fweb/issues/7/notes");
  expect(Object.fromEntries(first!.searchParams)).toEqual({ sort: "desc", order_by: "created_at", activity_filter: "only_comments", per_page: "3", page: "1" });
  expect(second!.searchParams.get("page")).toBe("2");
});

it("reads Linear comments through the issue connection", async () => {
  const fetch = vi.fn<WorkFetch>(async () => reply({ data: { issue: { comments: {
    nodes: [{ id: "c2", body: "New", createdAt: date(2), url: "https://linear.app/c2", user: { id: "u", name: "Ada" } }, { id: "c1", body: "Old", createdAt: date(1), user: null }],
    pageInfo: { hasNextPage: true, endCursor: "next" },
  } } } }));
  const adapter = linearWorkAdapter({ apiKey: "not-real", fetch });
  expect(await adapter.listComments!("ENG-1", { limit: 2, cursor: "here" })).toMatchObject({ items: [{ id: "c2", author: { displayName: "Ada" } }, { id: "c1" }], nextCursor: "next" });
  expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body)).variables).toEqual({ id: "ENG-1", first: 2, after: "here" });
  const missing = linearWorkAdapter({ apiKey: "not-real", fetch: async () => reply({ data: { issue: null } }) });
  await expect(missing.listComments!("ENG-2")).rejects.toBeInstanceOf(WorkNotFoundError);
});

it("reads Jira comments by offset", async () => {
  const comment = (id: string, text: string) => ({ id, created: date(1), body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] } });
  const fetch = vi.fn<WorkFetch>(async (input) => reply(new URL(String(input)).searchParams.get("startAt") === "0"
    ? { startAt: 0, maxResults: 2, total: 3, comments: [comment("3", "C"), comment("2", "B")] }
    : { startAt: 2, maxResults: 2, total: 3, comments: [comment("1", "A")] }));
  const adapter = jiraWorkAdapter({ baseUrl: "https://acme.atlassian.net", fetch });
  const first = await adapter.listComments!("ENG-1", { limit: 2 });
  expect(bodies(first)).toEqual(["C", "B"]);
  const second = await adapter.listComments!("ENG-1", { limit: 2, cursor: first.nextCursor! });
  expect(bodies(second)).toEqual(["A"]);
  expect(second.nextCursor).toBeUndefined();
  expect(String(fetch.mock.calls[0]![0])).toBe("https://acme.atlassian.net/rest/api/3/issue/ENG-1/comment?startAt=0&maxResults=2&orderBy=-created");
});

describe("Azure DevOps", () => {
  const item = (project: string) => ({ id: 42, rev: 3, fields: { "System.TeamProject": project, "System.Title": "One" } });

  it("reads comments newest first with the provider's token", async () => {
    const fetch = vi.fn<WorkFetch>(async (input) => reply(String(input).includes("/comments?")
      ? { totalCount: 3, count: 1, comments: [{ id: 9, text: "New", createdDate: date(2), createdBy: { id: "u", displayName: "Ada" } }], continuationToken: "token" }
      : item("Platform")));
    const adapter = azureDevOpsWorkAdapter({ organization: "acme", project: "Platform", fetch });
    expect(await adapter.listComments!("42", { limit: 1, cursor: "before" })).toMatchObject({ items: [{ id: "9", body: "New", author: { displayName: "Ada" } }], nextCursor: "token" });
    expect(Object.fromEntries(new URL(String(fetch.mock.calls[1]![0])).searchParams)).toEqual({ $top: "1", order: "desc", "api-version": "7.1-preview.4", continuationToken: "before" });
  });

  it("does not read comments of another project", async () => {
    const fetch = vi.fn<WorkFetch>(async () => reply(item("Other")));
    await expect(azureDevOpsWorkAdapter({ organization: "acme", project: "Platform", fetch }).listComments!("42")).rejects.toThrow("outside the configured project");
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe("every adapter", () => {
  const fetch: WorkFetch = async () => reply({ message: "not a list" });
  const adapters: WorkAdapter[] = [
    githubWorkAdapter({ owner: "acme", repo: "web", fetch }), gitlabWorkAdapter({ project: "acme/web", fetch }), linearWorkAdapter({ fetch }),
    jiraWorkAdapter({ baseUrl: "https://acme.atlassian.net", fetch }), azureDevOpsWorkAdapter({ organization: "acme", project: "Platform", fetch }),
  ];

  it.each(adapters.map((adapter) => [adapter.provider, adapter] as const))("%s declares the capability and validates its input", async (_name, adapter) => {
    expect(adapter.capabilities.listComments).toBe(true);
    await expect(adapter.listComments!("1", { limit: 101 })).rejects.toBeInstanceOf(WorkValidationError);
    await expect(adapter.listComments!("1")).rejects.toThrow();
    const signal = AbortSignal.abort(new Error("stop"));
    await expect(adapter.listComments!("1", {}, { signal })).rejects.toThrow("stop");
  });

  it.each(adapters.filter((adapter) => ["github", "gitlab", "jira"].includes(adapter.provider)).map((adapter) => [adapter.provider, adapter] as const))(
    "%s rejects a cursor of another list", async (provider, adapter) => {
      await expect(adapter.listComments!("1", { cursor: `${provider}:page:2` })).rejects.toBeInstanceOf(WorkValidationError);
    });
});

describe("client", () => {
  const memory = () => memoryWorkAdapter({ items: [workItemFixture({ id: "1", identifier: "MEM-1", title: "First" })] });
  const older = (adapter: WorkAdapter): WorkAdapter => {
    const { listComments: _list, ...rest } = adapter;
    const { listComments: _flag, ...capabilities } = adapter.capabilities;
    return { ...rest, capabilities };
  };

  it("still accepts adapters written before comments could be listed", async () => {
    const work = createWorkClient({ adapter: older(memory()) });
    expect(work.capabilities.listComments).toBe(false);
    await expect(work.listComments("1")).rejects.toBeInstanceOf(WorkUnsupportedError);
    await expect(work.prepareComment("1", { body: "Hi" }, { checkDuplicates: true })).rejects.toBeInstanceOf(WorkUnsupportedError);
    expect((await work.commit(await work.prepareComment("1", { body: "Hi" }))).comment.body).toBe("Hi");
  });

  it("checks for duplicates only on request", async () => {
    const adapter = memory();
    await adapter.addComment("1", { body: "Hi" });
    const work = createWorkClient({ adapter });
    adapter.clearCalls();
    const plain = await work.prepareComment("1", { body: "Hi" });
    expect(plain).not.toHaveProperty("duplicates");
    expect(plain.warnings).toEqual([]);
    expect(adapter.calls.map((call) => call.operation)).toEqual(["get"]);
  });

  it.each([
    ["Fixed\r\n- a \n", "Fixed\n* a", true],
    ["Use `a_b` (v1.2)", "Use `a\\_b` \\(v1.2\\)", true],
    ["+1", "-1", false],
    ["Deployed", "deployed", false],
    ["Deployed v1", "Deployed v10", false],
    ["a\nb", "a\n\nb", false],
  ])("compares %j with %j", async (existing, wanted, same) => {
    const adapter = memory();
    await adapter.addComment("1", { body: existing });
    const plan = await createWorkClient({ adapter }).prepareComment("1", { body: wanted }, { checkDuplicates: true });
    expect(plan.duplicates).toHaveLength(same ? 1 : 0);
    expect(plan.warnings.map((warning) => warning.code)).toEqual(same ? ["possible_duplicate"] : []);
  });

  it("looks behind a nearly empty newest page, and stops after about 100 comments", async () => {
    const adapter = memory();
    const list = vi.fn<NonNullable<WorkAdapter["listComments"]>>(async (_id, input) => input?.cursor
      ? { items: [{ id: "2", body: "Hi", createdAt: date(1), raw: "payload", author: { id: "a", displayName: "Ada", provider: "memory", raw: "payload" } }], nextCursor: "even older" }
      : { items: [{ id: "3", body: "Other", createdAt: date(2) }], nextCursor: "older" });
    const plan = await createWorkClient({ adapter: { ...adapter, listComments: list } }).prepareComment("1", { body: "Hi" }, { checkDuplicates: true });
    expect(plan.duplicates).toEqual([{ id: "2", body: "Hi", createdAt: date(1), author: { id: "a", displayName: "Ada", provider: "memory" } }]);
    expect(plan.warnings[0]!.message).toBe(`MEM-1 already has this comment by Ada, posted ${date(1)}`);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("commits a duplicate only when it is accepted, and replays a finished key first", async () => {
    const adapter = memory();
    const work = createWorkClient({ adapter });
    const prepare = () => work.prepareComment("1", { body: "Hi" }, { checkDuplicates: true });
    await work.commit(await prepare(), { idempotencyKey: "a" });
    const repeated = await prepare();
    await expect(work.commit(repeated)).rejects.toBeInstanceOf(WorkUnsupportedError);
    expect((await work.commit(repeated, { idempotencyKey: "a" })).replayed).toBe(true);
    await expect(work.commit(repeated, { idempotencyKey: "b" })).rejects.toBeInstanceOf(WorkUnsupportedError);
    // The refusal sent nothing, so the key is still free.
    expect((await work.commit(repeated, { idempotencyKey: "b", acceptWarnings: true })).replayed).toBe(false);
    expect(adapter.comments.get("1")).toHaveLength(2);
  });
});
