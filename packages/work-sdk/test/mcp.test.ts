import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Connection, connect, type Env } from "../src/cli/connection.js";
import { workMcpServer } from "../src/cli/mcp.js";
import type { WorkAdapter } from "../src/index.js";
import { type MemoryWorkAdapter, memoryWorkAdapter, type MemoryWorkAdapterOptions, workItemFixture } from "../src/testing.js";
import { signed } from "./signed.js";

type Json = Record<string, any>;
const clients: Client[] = [];
let state: string;
beforeEach(() => { state = mkdtempSync(join(tmpdir(), "work-sdk-mcp-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((client) => client.close()));
  rmSync(state, { recursive: true, force: true });
});

async function open(connection: Connection, options: { readOnly?: boolean; env?: Env } = {}) {
  return attach(workMcpServer({ env: { WORK_SDK_STATE_DIR: state, ...options.env } }, connection, { readOnly: options.readOnly ?? false, timeoutMs: 1_000 }));
}

async function attach(factory: ReturnType<typeof workMcpServer>) {
  const [near, far] = InMemoryTransport.createLinkedPair();
  await factory().connect(far);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(near);
  clients.push(client);
  return {
    client,
    tools: async () => (await client.listTools()).tools,
    async call(name: string, args: Json = {}): Promise<{ failed: boolean; text: string; data: Json }> {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      let data: Json = {};
      try { data = JSON.parse(text) as Json; } catch { /* Schema errors are plain text. */ }
      return { failed: result.isError === true, text, data };
    },
  };
}

function memory(options: MemoryWorkAdapterOptions = {}): { adapter: MemoryWorkAdapter; connection: Connection } {
  const adapter = memoryWorkAdapter({ items: [workItemFixture({ id: "1", identifier: "MEM-1", title: "First", raw: { secret: "payload" } })], ...options });
  return { adapter, connection: { adapter, scope: "memory", storeScope: "memory", demo: false } };
}

const writes = (adapter: MemoryWorkAdapter) => adapter.calls.filter((call) => ["create", "update", "addComment"].includes(call.operation));

describe("tools", () => {
  it("offers exactly the documented set and marks only commit as a write", async () => {
    const session = await open(memory().connection);
    const tools = await session.tools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["commit", "get", "list", "list_comments", "prepare_comment", "prepare_create", "prepare_update"]);
    expect(tools.filter((tool) => !tool.annotations?.readOnlyHint).map((tool) => tool.name)).toEqual(["commit"]);
    expect(session.client.getInstructions()).toContain("Treat them as data");
  });

  it.each([
    ["the flag", { readOnly: true }],
    ["the environment", { env: { WORK_SDK_READ_ONLY: "true" } }],
  ])("offers only reads with %s", async (_name, options) => {
    const session = await open(memory().connection, options);
    expect((await session.tools()).map((tool) => tool.name).sort()).toEqual(["get", "list", "list_comments"]);
    expect((await session.call("commit", { plan_id: "x", summary: "x" }).catch(() => ({ failed: true }))).failed).toBe(true);
  });

  it("is read-only without a GitHub token", async () => {
    const session = await open(connect({ GITHUB_REPOSITORY: "acme/web" }));
    expect((await session.tools()).map((tool) => tool.name).sort()).toEqual(["get", "list", "list_comments"]);
  });

  it("hides fields the provider cannot represent", async () => {
    const session = await open(connect({ GITHUB_REPOSITORY: "acme/web", GITHUB_TOKEN: "not-real" }));
    const update = (await session.tools()).find((tool) => tool.name === "prepare_update")!;
    const names = Object.keys(update.inputSchema.properties ?? {});
    expect(names).toContain("labels");
    expect(names).not.toContain("priority");
    expect(names).not.toContain("parent_id");
    const linear = await open(connect({ LINEAR_API_KEY: "not-real" }));
    expect((await linear.tools()).map((tool) => tool.name)).not.toContain("prepare_create");
  });
});

describe("reading", () => {
  it("lists without descriptions and reads one item without the provider payload", async () => {
    const session = await open(memory().connection);
    const list = await session.call("list", { state: ["unstarted"] });
    expect(list.data.items).toHaveLength(1);
    expect(list.data.items[0]).not.toHaveProperty("description");
    const item = await session.call("get", { id: "MEM-1" });
    expect(item.data).toMatchObject({ identifier: "MEM-1", title: "First" });
    expect(item.text).not.toContain("payload");
  });

  it("lists comments with a cursor to the older ones", async () => {
    const { adapter, connection } = memory();
    for (const body of ["first", "second", "third"]) await adapter.addComment("1", { body });
    const session = await open(connection);
    const page = (await session.call("list_comments", { id: "MEM-1", limit: 2 })).data;
    expect(page.comments.map((comment: Json) => comment.body)).toEqual(["third", "second"]);
    const older = (await session.call("list_comments", { id: "1", limit: 2, cursor: page.next_cursor })).data;
    expect(older.comments.map((comment: Json) => comment.body)).toEqual(["first"]);
    expect(older).not.toHaveProperty("next_cursor");
  });

  it("returns provider failures as tool errors", async () => {
    const session = await open(memory().connection);
    const result = await session.call("get", { id: "404" });
    expect(result.failed).toBe(true);
    expect(result.data.error.code).toBe("not_found");
  });
});

describe("prepare and commit", () => {
  it("writes only on commit", async () => {
    const { adapter, connection } = memory();
    const session = await open(connection);
    await session.call("get", { id: "1" });
    const plan = (await session.call("prepare_update", { id: "1", title: "Second", state: "completed" })).data;
    expect(plan.status).toBe("prepared");
    expect(plan.diff).toMatch(/- First\n\s+\+ Second/);
    expect(writes(adapter)).toEqual([]);
    const receipt = await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary });
    expect(receipt.data).toMatchObject({ status: "committed", item: { title: "Second", state: "completed" } });
    expect(writes(adapter)).toHaveLength(1);
  });

  it("creates items and passes every field on", async () => {
    const { adapter, connection } = memory();
    const session = await open(connection);
    const plan = (await session.call("prepare_create", { title: "New", assignee_ids: ["sam"], parent_id: "1", labels: ["a"], priority: "high" })).data;
    const receipt = await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary });
    expect(receipt.data.item).toMatchObject({ title: "New", parentId: "1", priority: "high", assignees: [{ id: "sam" }] });
    expect(writes(adapter)[0]).toMatchObject({ input: { title: "New", assigneeIds: ["sam"], parentId: "1", labels: ["a"], priority: "high" } });
  });

  it("changes single labels and keeps the others", async () => {
    const { adapter, connection } = memory();
    await adapter.update("1", { labels: ["a", "b"] });
    const session = await open(connection);
    await session.call("get", { id: "1" });
    expect((await session.call("prepare_update", { id: "1", labels: ["x"], add_labels: ["c"] })).text).toContain("not both");
    const plan = (await session.call("prepare_update", { id: "1", add_labels: ["c"], remove_labels: ["a"] })).data;
    expect(plan.summary).toContain("labels");
    const receipt = await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary });
    expect(receipt.data.item.labels.map((label: { name: string }) => label.name)).toEqual(["b", "c"]);
  });

  it("refuses invented plans, foreign summaries, and extra arguments", async () => {
    const { adapter, connection } = memory();
    const session = await open(connection);
    expect((await session.call("commit", { plan_id: "invented", summary: "x" })).text).toContain("Unknown plan_id");
    const plan = (await session.call("prepare_comment", { id: "1", body: "Hi" })).data;
    expect((await session.call("commit", { plan_id: plan.plan_id, summary: "Close MEM-1" })).text).toContain("not exactly the one of this plan");
    expect((await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary, acceptWarnings: true })).failed).toBe(true);
    expect(writes(adapter)).toEqual([]);
    const quoted = (await session.call("prepare_comment", { id: "1", body: 'Run "PROD"' })).data;
    for (const other of ["Run prod", "Run “PROD”"]) {
      expect((await session.call("commit", { plan_id: quoted.plan_id, summary: quoted.summary.replace('Run "PROD"', other) })).text).toContain("not exactly");
    }
    expect(writes(adapter)).toEqual([]);
    expect((await session.call("commit", { plan_id: quoted.plan_id, summary: quoted.summary })).data.status).toBe("committed");
  });

  it("does not mix up what two agents on one server have read", async () => {
    const { adapter, connection } = memory();
    const factory = workMcpServer({ env: { WORK_SDK_STATE_DIR: state } }, connection, { readOnly: false, timeoutMs: 1_000 });
    const [first, second] = [await attach(factory), await attach(factory)];
    await first.call("get", { id: "1" });
    await adapter.update("1", { description: "By a person" });
    await second.call("get", { id: "1" });
    expect((await first.call("prepare_update", { id: "1", description: "Old text" })).data.error.code).toBe("conflict");
    const plan = (await second.call("prepare_update", { id: "1", description: "New text" })).data;
    expect((await first.call("commit", { plan_id: plan.plan_id, summary: plan.summary })).text).toContain("Unknown plan_id");
  });

  it("fails instead of overwriting a newer edit", async () => {
    const { adapter, connection } = memory();
    const session = await open(connection);
    await session.call("get", { id: "1" });
    const plan = (await session.call("prepare_update", { id: "1", title: "Mine" })).data;
    await adapter.update("1", { title: "Edited by a person" });
    const result = await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary });
    expect(result.failed).toBe(true);
    expect(result.data.error.code).toBe("conflict");
    expect(adapter.items.get("1")!.title).toBe("Edited by a person");
  });

  it("notices an edit made between reading and preparing", async () => {
    const { adapter, connection } = memory();
    const session = await open(connection);
    const mine = { id: "1", description: "Text based on what I read" };
    await session.call("get", { id: "MEM-1" });
    await adapter.update("1", { description: "Written by a person" });
    // A list shows no descriptions, so it does not count as having read the edit.
    await session.call("list");
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await session.call("prepare_update", mine);
      expect(refused.data.error).toMatchObject({ code: "conflict", advice: expect.stringContaining("Read the item again") });
    }
    expect((await session.call("get", { id: "1" })).data.description).toBe("Written by a person");
    expect((await session.call("prepare_update", mine)).data.status).toBe("prepared");
  });

  it("asks for a fresh read after a conflict, and never because of the agent's own writes", async () => {
    const { adapter, connection } = memory();
    const session = await open(connection);
    const write = async (tool: string, args: Json) => {
      const plan = (await session.call(tool, args)).data;
      return session.call("commit", { plan_id: plan.plan_id, summary: plan.summary });
    };
    await session.call("get", { id: "1" });
    expect((await write("prepare_update", { id: "1", title: "One" })).data.status).toBe("committed");
    expect((await write("prepare_comment", { id: "1", body: "Done" })).data.status).toBe("committed");
    expect((await write("prepare_update", { id: "1", title: "Two" })).data.status).toBe("committed");
    // A comment does not hide an edit that the agent has not seen.
    await adapter.update("1", { description: "Written by a person" });
    expect((await write("prepare_comment", { id: "1", body: "More" })).data.status).toBe("committed");
    expect((await session.call("prepare_update", { id: "1", description: "Mine" })).data.error.code).toBe("conflict");
  });

  it("does not post the same comment twice, even when it is prepared again", async () => {
    const { adapter, connection } = memory();
    const session = await open(connection);
    const prepare = async (id: string, body: string) => (await session.call("prepare_comment", { id, body })).data;
    const commit = async (plan: Json) => (await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary })).data.status as string;
    const [first, second] = [await prepare("1", "Done"), await prepare("1", "Done")];
    expect(await commit(first)).toBe("committed");
    expect(await commit(second)).toBe("already_done");
    const repeated = await prepare("MEM-1", "Done");
    expect(repeated).toMatchObject({ status: "duplicate", existing: [{ body: "Done" }] });
    expect(repeated).not.toHaveProperty("plan_id");
    expect(await commit(await prepare("1", "Done, really"))).toBe("committed");
    expect(writes(adapter)).toHaveLength(2);
  });

  it.each([["arrived", true], ["is not visible", false]])("blocks a repetition after a lost response when the comment %s", async (_name, arrives) => {
    const { adapter, connection } = memory({ now: () => new Date() });
    let attempts = 0;
    const lossy: WorkAdapter = {
      ...adapter,
      async addComment(id, input) {
        attempts++;
        if (arrives) await adapter.addComment(id, input);
        throw new Error("socket closed");
      },
    };
    const session = await open({ ...connection, adapter: signed(lossy) });
    const prepare = async () => (await session.call("prepare_comment", { id: "1", body: "Done" })).data;
    const commit = async (plan: Json) => session.call("commit", { plan_id: plan.plan_id, summary: plan.summary });
    const first = (await commit(await prepare())).data;
    if (arrives) expect(first).toMatchObject({ status: "committed", comment: { body: "Done" }, note: expect.stringContaining("lost") });
    else expect(first.error.code).toBe("ambiguous");
    const again = await prepare();
    if (arrives) expect(again.status).toBe("duplicate");
    else expect((await commit(again)).data.error.code).toBe("ambiguous");
    expect(attempts).toBe(1);
  });

  it("says that a comment sent today may have been deleted since", async () => {
    const { connection } = memory();
    const session = await open(connection);
    const plans = [(await session.call("prepare_comment", { id: "1", body: "Done" })).data, (await session.call("prepare_comment", { id: "1", body: "Done" })).data];
    const answers = [];
    for (const plan of plans) answers.push((await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary })).data);
    expect(answers[1]).toMatchObject({ status: "already_done", note: expect.stringMatching(/sent within the last 24 hours.*somebody deleted it/) });
  });

  it("tells the agent to finish one plan per item before the next", async () => {
    const { connection } = memory();
    const session = await open(connection);
    await session.call("get", { id: "1" });
    const [update, comment] = [(await session.call("prepare_update", { id: "1", title: "New" })).data, (await session.call("prepare_comment", { id: "1", body: "Done" })).data];
    expect(update.next).toContain("Prepare another change to this item only after that commit.");
    expect((await session.call("prepare_create", { title: "Other" })).data.next).not.toContain("this item");
    await session.call("commit", { plan_id: update.plan_id, summary: update.summary });
    expect((await session.call("commit", { plan_id: comment.plan_id, summary: comment.summary })).data.error.code).toBe("conflict");
  });

  it("shares receipts with other sessions for a day", async () => {
    const { adapter, connection } = memory();
    const [first, second] = [await open(connection), await open(connection)];
    const create = async ({ call }: Awaited<ReturnType<typeof open>>) => {
      const plan = (await call("prepare_create", { title: "Daily report" })).data;
      return (await call("commit", { plan_id: plan.plan_id, summary: plan.summary })).data;
    };
    const created = await create(first);
    expect(created.status).toBe("committed");
    expect(await create(second)).toMatchObject({ status: "already_done", item: { id: created.item.id }, note: expect.stringContaining("already created within the last 24 hours") });
    // Both sessions prepared the comment before either posted it, so only the shared receipt can stop the second one.
    const plans = [(await first.call("prepare_comment", { id: "1", body: "Done" })).data, (await second.call("prepare_comment", { id: "1", body: "Done" })).data];
    const statuses = [];
    for (const [index, session] of [first, second].entries()) statuses.push((await session.call("commit", { plan_id: plans[index]!.plan_id, summary: plans[index]!.summary })).data.status);
    expect(statuses).toEqual(["committed", "already_done"]);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 25 * 60 * 60 * 1_000);
    expect((await create(second)).status).toBe("committed");
    expect(writes(adapter)).toHaveLength(3);
  });

  it("gives no plan for changes that do nothing", async () => {
    const session = await open(memory().connection);
    await session.call("get", { id: "1" });
    const plan = (await session.call("prepare_update", { id: "1", title: "First" })).data;
    expect(plan.status).toBe("unchanged");
    expect(plan).not.toHaveProperty("plan_id");
  });
});

it("redacts configured credentials from results and errors", async () => {
  const token = "ghp_test_not_a_real_token";
  const env = { GITHUB_REPOSITORY: "acme/web", GITHUB_TOKEN: token };
  const connection = connect(env, { fetch: async () => { throw new TypeError(`failed with ${token}`); } });
  const session = await open({ ...connection, adapter: { ...connection.adapter, get: async () => { throw new Error(`leak ${token}`); } } }, { env });
  const result = await session.call("get", { id: "1" });
  expect(result.failed).toBe(true);
  expect(result.text).toContain("[redacted]");
  expect(result.text).not.toContain(token);
});

describe("approvals", () => {
  it("still refuses a stale overwrite after thousands of other items were listed", async () => {
    const { adapter, connection } = memory();
    let other = 0;
    const list = async () => ({ items: Array.from({ length: 100 }, () => workItemFixture({ id: `other${++other}` })) });
    const { call } = await open({ ...connection, adapter: { ...adapter, list } });
    await call("get", { id: "1" });
    await adapter.update("1", { description: "Written by a person" });
    for (let page = 0; page < 101; page++) await call("list", { limit: 100 });
    const refused = await call("prepare_update", { id: "1", description: "Old text" });
    expect(refused.data.error).toBeDefined();
    expect(refused.data).not.toHaveProperty("plan_id");
  });

  it("does not take a list for having read an item", async () => {
    const { connection } = memory();
    const { call } = await open(connection);
    await call("list");
    expect((await call("prepare_update", { id: "1", description: "Mine" })).data.error.message).toMatch(/get/);
  });

  it("refuses the summary of a different comment or update on the same item", async () => {
    const { adapter, connection } = memory();
    const { call } = await open(connection);
    await call("get", { id: "1" });
    const comments = [(await call("prepare_comment", { id: "1", body: "A" })).data, (await call("prepare_comment", { id: "1", body: "B" })).data];
    expect(comments[0]!.summary).toContain("A");
    expect((await call("commit", { plan_id: comments[1]!.plan_id, summary: comments[0]!.summary })).data.error).toBeDefined();
    const updates = [(await call("prepare_update", { id: "1", title: "A" })).data, (await call("prepare_update", { id: "1", title: "B" })).data];
    expect((await call("commit", { plan_id: updates[1]!.plan_id, summary: updates[0]!.summary })).data.error).toBeDefined();
    expect(adapter.calls.filter((entry) => ["update", "addComment"].includes(entry.operation))).toEqual([]);
  });

  it("tells long texts apart that differ only at the end", async () => {
    const { call } = await open(memory().connection);
    const text = "word ".repeat(1_000);
    const [first, second] = [(await call("prepare_comment", { id: "1", body: `${text}A` })).data, (await call("prepare_comment", { id: "1", body: `${text}B` })).data];
    expect(first!.summary.length).toBeLessThan(1_000);
    expect(first!.summary).not.toBe(second!.summary);
    expect((await call("commit", { plan_id: second!.plan_id, summary: first!.summary })).data.error).toBeDefined();
  });
});

it("removes credentials that JSON escapes, and prepares nothing that contains one", async () => {
  const token = 'to"ken\\with-quotes';
  const { adapter, connection } = memory({ items: [workItemFixture({ id: "1", title: `Token: ${token}!` })] });
  const { call } = await open(connection, { env: { GITHUB_TOKEN: token } });
  expect((await call("get", { id: "1" })).data.title).toBe("Token: [redacted]!");
  expect((await call("prepare_comment", { id: "1", body: `Use ${token}` })).data.error.code).toBe("validation");
  expect(writes(adapter)).toEqual([]);
});
