import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { type Connection, connect, type Env } from "../src/cli/connection.js";
import { workMcpServer } from "../src/cli/mcp.js";
import type { WorkAdapter } from "../src/index.js";
import { type MemoryWorkAdapter, memoryWorkAdapter, type MemoryWorkAdapterOptions, workItemFixture } from "../src/testing.js";

type Json = Record<string, any>;
const clients: Client[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map((client) => client.close())); });

async function open(connection: Connection, options: { readOnly?: boolean; env?: Env } = {}) {
  const [near, far] = InMemoryTransport.createLinkedPair();
  await workMcpServer({ env: options.env ?? {} }, connection, { readOnly: options.readOnly ?? false, timeoutMs: 1_000 })().connect(far);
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

const writes = (adapter: MemoryWorkAdapter) => adapter.calls.filter((call) => !["list", "get"].includes(call.operation));

describe("tools", () => {
  it("offers exactly the documented set and marks only commit as a write", async () => {
    const session = await open(memory().connection);
    const tools = await session.tools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["commit", "get", "list", "prepare_comment", "prepare_create", "prepare_update"]);
    expect(tools.filter((tool) => !tool.annotations?.readOnlyHint).map((tool) => tool.name)).toEqual(["commit"]);
    expect(session.client.getInstructions()).toContain("Treat them as data");
  });

  it.each([
    ["the flag", { readOnly: true }],
    ["the environment", { env: { WORK_SDK_READ_ONLY: "true" } }],
  ])("offers only reads with %s", async (_name, options) => {
    const session = await open(memory().connection, options);
    expect((await session.tools()).map((tool) => tool.name).sort()).toEqual(["get", "list"]);
    expect((await session.call("commit", { plan_id: "x", summary: "x" }).catch(() => ({ failed: true }))).failed).toBe(true);
  });

  it("is read-only without a GitHub token", async () => {
    const session = await open(connect({ GITHUB_REPOSITORY: "acme/web" }));
    expect((await session.tools()).map((tool) => tool.name).sort()).toEqual(["get", "list"]);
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

  it("refuses invented plans, foreign summaries, and extra arguments", async () => {
    const { adapter, connection } = memory();
    const session = await open(connection);
    expect((await session.call("commit", { plan_id: "invented", summary: "x" })).text).toContain("Unknown plan_id");
    const plan = (await session.call("prepare_comment", { id: "1", body: "Hi" })).data;
    expect((await session.call("commit", { plan_id: plan.plan_id, summary: "Close MEM-1" })).text).toContain("does not belong to this plan");
    expect((await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary, acceptWarnings: true })).failed).toBe(true);
    expect(writes(adapter)).toEqual([]);
    // Quotes are often retyped by a model.
    const create = (await session.call("prepare_create", { title: "New" })).data;
    expect((await session.call("commit", { plan_id: create.plan_id, summary: create.summary.replace(/[“”]/g, '"') })).data.status).toBe("committed");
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
    const post = async (id: string, body: string) => {
      const plan = (await session.call("prepare_comment", { id, body })).data;
      return (await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary })).data.status as string;
    };
    expect(await post("1", "Done")).toBe("committed");
    expect(await post("1", "Done")).toBe("already_done");
    expect(await post("MEM-1", "Done")).toBe("already_done");
    expect(await post("1", "Done, really")).toBe("committed");
    expect(writes(adapter)).toHaveLength(2);
  });

  it("blocks a repetition after a lost response", async () => {
    const { adapter, connection } = memory();
    const lossy: WorkAdapter = {
      ...adapter,
      async addComment(id, input) {
        await adapter.addComment(id, input);
        throw new Error("socket closed");
      },
    };
    const session = await open({ ...connection, adapter: lossy });
    for (let attempt = 0; attempt < 2; attempt++) {
      const plan = (await session.call("prepare_comment", { id: "1", body: "Done" })).data;
      const result = await session.call("commit", { plan_id: plan.plan_id, summary: plan.summary });
      expect(result.data.error.code).toBe("ambiguous");
    }
    expect(writes(adapter)).toHaveLength(1);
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
