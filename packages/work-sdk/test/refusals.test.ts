import { describe, expect, it, vi } from "vitest";
import { azureDevOpsWorkAdapter } from "../src/azure-devops.js";
import { createWorkClient } from "../src/client.js";
import { WorkAmbiguousCommitError, WorkAuthorizationError, WorkError, WorkUnsupportedError, WorkValidationError } from "../src/errors.js";
import { githubWorkAdapter } from "../src/github.js";
import { gitlabWorkAdapter } from "../src/gitlab.js";
import type { WorkFetch } from "../src/http.js";
import type { IdempotencyStore, WorkAdapter } from "../src/index.js";
import { jiraWorkAdapter } from "../src/jira.js";
import { linearWorkAdapter } from "../src/linear.js";
import { MemoryIdempotencyStore } from "../src/store.js";
import { memoryWorkAdapter, workItemFixture } from "../src/testing.js";
import { signed } from "./signed.js";

const reply = (value: unknown, status = 200) => new Response(value === undefined ? null : JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const dates = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const caught = (promise: Promise<unknown>): Promise<WorkError> => promise.then(() => { throw new Error("expected a failure"); }, (error: WorkError) => error);

/** Reads succeed and every write gets the given answer. */
type Answer = () => Response | Promise<Response>;
const isWrite = (init?: RequestInit) => (init?.method ?? "GET") !== "GET" && !String(init?.body).includes("query WorkSdk");
const server = (read: unknown, answer: Answer): WorkFetch => async (_url, init) => isWrite(init) ? answer() : reply(read);

const adapters: Record<string, (answer: Answer) => WorkAdapter> = {
  github: (answer) => githubWorkAdapter({ owner: "acme", repo: "web", fetch: server({ number: 1, title: "One", state: "open", ...dates }, answer) }),
  gitlab: (answer) => gitlabWorkAdapter({ project: "acme/web", fetch: server({ iid: 1, title: "One", state: "opened", ...dates }, answer) }),
  linear: (answer) => linearWorkAdapter({ apiKey: "not-real", teamId: "team", fetch: server({ data: { issue: { id: "1", identifier: "ENG-1", title: "One", createdAt: dates.created_at, updatedAt: dates.updated_at } } }, answer) }),
  jira: (answer) => jiraWorkAdapter({ baseUrl: "https://acme.atlassian.net", projectKey: "ENG", fetch: server({ id: "1", key: "ENG-1", fields: { summary: "One", created: dates.created_at, updated: dates.updated_at } }, answer) }),
  "azure-devops": (answer) => azureDevOpsWorkAdapter({ organization: "acme", project: "Platform", fetch: server({ id: 1, rev: 1, fields: { "System.TeamProject": "Platform", "System.Title": "One" } }, answer) }),
};
const operations: Array<(adapter: WorkAdapter) => Promise<unknown>> = [
  (adapter) => adapter.create({ title: "New" }), (adapter) => adapter.update("1", { title: "New" }), (adapter) => adapter.addComment("1", { body: "Hi" }),
];
const network = (code: string) => (): never => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) }); };

describe.each(Object.entries(adapters))("%s", (provider, connect) => {
  it.each([401, 403, 404, 429])("knows that nothing was applied after a %i", async (status) => {
    for (const run of operations) expect(await caught(run(connect(() => reply({ message: "no" }, status))))).toMatchObject({ status, notApplied: true });
  });

  it.each([408, 500, 502, 503, 504])("does not know after a %i", async (status) => {
    for (const run of operations) expect((await caught(run(connect(() => reply({ message: "no" }, status))))).notApplied).toBe(false);
  });

  it("separates an unreachable host from a lost answer", async () => {
    for (const run of operations) {
      for (const code of ["ENOTFOUND", "ECONNREFUSED"]) expect((await caught(run(connect(network(code))))).notApplied).toBe(true);
      for (const code of ["ECONNRESET", "UND_ERR_HEADERS_TIMEOUT", "ETIMEDOUT"]) expect((await caught(run(connect(network(code))))).notApplied).toBe(false);
    }
  });

  it("does not know after a success that it cannot read", async () => {
    for (const run of [operations[0]!, operations[2]!]) expect((await caught(run(connect(() => reply({ unexpected: true }))))).notApplied).toBe(false);
  });

  it.runIf(provider !== "linear")("counts 400, 409, and 422 as refusals", async () => {
    for (const status of [400, 409, 422]) expect((await caught(connect(() => reply({}, status)).addComment("1", { body: "Hi" }))).notApplied).toBe(true);
  });

  it("knows that a stale revision was refused before the write", async () => {
    const write = vi.fn(() => reply({}));
    expect((await caught(connect(write).update("1", { title: "New" }, { expectedRevision: "999" }))).notApplied).toBe(provider === "azure-devops" ? false : true);
    expect(write).toHaveBeenCalledTimes(provider === "azure-devops" ? 1 : 0);
  });
});

describe("Linear", () => {
  const failing = (errors: unknown[], status = 200) => caught(adapters.linear!(() => reply({ data: null, errors }, status)).addComment("1", { body: "Hi" }));
  const error = (code: string | undefined, path?: unknown[]) => ({ message: "No", ...(path ? { path } : {}), extensions: { code } });

  it.each([["INPUT_ERROR", 200], ["FORBIDDEN", 400], ["RATELIMITED", 400], ["GRAPHQL_VALIDATION_FAILED", 400]])("reads the refusal %s", async (code, status) => {
    expect((await failing([error(code, ["commentCreate"])], status)).notApplied).toBe(true);
  });

  it("does not trust the status, a nested error, or an unknown code", async () => {
    expect((await failing([error("INTERNAL_SERVER_ERROR", ["commentCreate"])], 400)).notApplied).toBe(false);
    expect((await failing([error("FORBIDDEN", ["commentCreate", "comment", "user"])])).notApplied).toBe(false);
    expect((await failing([error("INPUT_ERROR"), error(undefined)])).notApplied).toBe(false);
    const undone = adapters.linear!(() => reply({ data: { commentCreate: { success: false } } }));
    expect((await caught(undone.addComment("1", { body: "Hi" }))).notApplied).toBe(false);
  });
});

it("reads the Azure DevOps sign-in page as a refusal", async () => {
  expect(await caught(adapters["azure-devops"]!(() => new Response("<html>", { status: 203 })).addComment("1", { body: "Hi" }))).toMatchObject({ code: "authentication", notApplied: true });
});

it("needs every address of a host to be unreachable", async () => {
  const failed = (...codes: string[]) => (): never => { throw new TypeError("fetch failed", { cause: Object.assign(new AggregateError(codes.map((code) => Object.assign(new Error(code), { code }))), { code: codes[0] }) }); };
  expect((await caught(adapters.github!(failed("ECONNREFUSED", "ECONNREFUSED")).addComment("1", { body: "Hi" }))).notApplied).toBe(true);
  expect((await caught(adapters.github!(failed("ECONNREFUSED", "ECONNRESET")).addComment("1", { body: "Hi" }))).notApplied).toBe(false);
});

describe("writes with several steps", () => {
  it("names the GitHub issue that exists although closing it was refused", async () => {
    const fetch: WorkFetch = async (_url, init) => init?.method === "PATCH" ? reply({}, 403) : reply({ number: 7, title: "New", state: "open", ...dates });
    const error = await caught(githubWorkAdapter({ owner: "acme", repo: "web", fetch }).create({ title: "New", state: "closed" }));
    expect(error).toMatchObject({ notApplied: false, message: expect.stringContaining("created issue #7"), details: { created: "issue #7" }, cause: { status: 403 } });
  });

  const jira = (writes: string[], refuse: string) => jiraWorkAdapter({ baseUrl: "https://acme.atlassian.net", projectKey: "ENG", fetch: async (url, init) => {
    const { pathname } = new URL(String(url));
    if (init?.method) {
      writes.push(`${init.method} ${pathname.split("/").at(-1)}`);
      if (pathname.endsWith(refuse)) return reply({}, 400);
      return pathname.endsWith("/issue") ? reply({ id: "1", key: "ENG-1" }, 201) : reply(undefined, 204);
    }
    if (pathname.endsWith("/transitions")) return reply({ transitions: [{ id: "31", name: "Done" }] });
    return reply({ id: "1", key: "ENG-1", fields: { summary: "One", created: dates.created_at, updated: dates.updated_at } });
  } });

  it("names the Jira issue that exists although its state is impossible", async () => {
    expect(await caught(jira([], "none").create({ title: "New", state: "Nowhere" }))).toMatchObject({ notApplied: false, message: expect.stringContaining("created ENG-1") });
  });

  it("checks a Jira state before it writes the fields, and stays unknown when only the second write is refused", async () => {
    const writes: string[] = [];
    expect((await caught(jira(writes, "none").update("ENG-1", { title: "New", state: "Nowhere" }))).notApplied).toBe(true);
    expect(writes).toEqual([]);
    expect((await caught(jira(writes, "/transitions").update("ENG-1", { title: "New", state: "Done" }))).notApplied).toBe(false);
    expect(writes).toEqual(["PUT ENG-1", "POST transitions"]);
  });

  it("stays unknown when GitHub ignored a field", async () => {
    const fetch: WorkFetch = async () => reply({ number: 7, title: "New", state: "open", labels: [], ...dates });
    expect(await caught(githubWorkAdapter({ owner: "acme", repo: "web", fetch }).create({ title: "New", labels: ["bug"] }))).toMatchObject({ code: "authorization", notApplied: false });
  });
});

describe("commit", () => {
  const memory = () => memoryWorkAdapter({ items: [workItemFixture({ id: "1", identifier: "MEM-1", title: "First" })] });
  /** Fails the next comment, before or after it is stored. */
  function flaky(error: unknown, arrives = false) {
    const base = memory();
    let failing = true;
    const adapter: WorkAdapter = { ...base, addComment: async (id, input) => {
      if (!failing) return base.addComment(id, input);
      failing = false;
      if (arrives) await base.addComment(id, input);
      throw error;
    } };
    return { base, adapter };
  }
  const refused = () => new WorkAuthorizationError("No", { status: 403, notApplied: true });

  it("throws the refusal itself and frees the key", async () => {
    const { adapter } = flaky(refused());
    const work = createWorkClient({ adapter });
    const plan = await work.prepareComment("1", { body: "Hi" });
    await expect(work.commit(plan, { idempotencyKey: "k" })).rejects.toBeInstanceOf(WorkAuthorizationError);
    expect((await work.commit(plan, { idempotencyKey: "k" })).replayed).toBe(false);
  });

  it.each([["a custom adapter that says nothing", new WorkAuthorizationError("No", { status: 403 })], ["another error", new Error("boom")], ["no error at all", undefined]])(
    "stays ambiguous after %s", async (_name, error) => {
      const work = createWorkClient({ adapter: flaky(error).adapter });
      const plan = await work.prepareComment("1", { body: "Hi" });
      for (let attempt = 0; attempt < 2; attempt++) await expect(work.commit(plan, { idempotencyKey: "k" })).rejects.toBeInstanceOf(WorkAmbiguousCommitError);
    });

  it("keeps the key free when a check before the write fails", async () => {
    let labels = [{ name: "other" }];
    const fetch = vi.fn<WorkFetch>(async (url, init) => String(url).includes("/labels?") ? reply(labels)
      : reply({ iid: 5, title: "New", state: "opened", labels: ["bug"], ...dates }, init?.method === "POST" ? 201 : 200));
    const work = createWorkClient({ adapter: gitlabWorkAdapter({ project: "acme/web", fetch }) });
    const plan = await work.prepareCreate({ title: "New", labels: ["bug"] });
    await expect(work.commit(plan, { idempotencyKey: "k" })).rejects.toBeInstanceOf(WorkValidationError);
    labels = [{ name: "bug" }];
    expect((await work.commit(plan, { idempotencyKey: "k" })).item.id).toBe("5");
  });

  it("does not start a write after an abort", async () => {
    const adapter = memory();
    const work = createWorkClient({ adapter });
    const plan = await work.prepareCreate({ title: "New" });
    await expect(work.commit(plan, { idempotencyKey: "k", signal: AbortSignal.abort(new Error("stop")) })).rejects.toThrow("stop");
    expect(adapter.calls).toEqual([]);
    await expect(work.commit(plan, { idempotencyKey: "k" })).resolves.toMatchObject({ replayed: false });
  });

  it("returns the receipt of a comment although the item cannot be read again", async () => {
    const base = memory();
    let reads = 0;
    const work = createWorkClient({ adapter: { ...base, get: async (id) => { if (++reads === 3) throw new Error("gone"); return base.get(id); } } });
    const receipt = await work.commit(await work.prepareComment("1", { body: "Hi" }), { idempotencyKey: "k" });
    expect(receipt).toMatchObject({ comment: { body: "Hi" }, item: { id: "1" } });
  });

  describe("reconcile", () => {
    const attempt = async (arrives: boolean, store?: IdempotencyStore) => {
      const { base, adapter } = flaky(new Error("socket closed"), arrives);
      const work = createWorkClient({ adapter: signed(adapter), ...(store ? { idempotencyStore: store } : {}) });
      await base.addComment("1", { body: "Hi" });
      const plan = await work.prepareComment("1", { body: "Hi" }, { checkDuplicates: true });
      await expect(work.commit(plan, { idempotencyKey: "k", acceptWarnings: true })).rejects.toBeInstanceOf(WorkAmbiguousCommitError);
      return { base, work, plan };
    };

    it("finds the comment that arrived, not the one that was there before, and settles the key", async () => {
      const { work, plan, base } = await attempt(true);
      expect(await work.reconcileComment(plan, { idempotencyKey: "k" })).toMatchObject({ status: "applied", result: { comment: { id: "comment-2" }, item: { id: "1" } } });
      expect(await work.commit(plan, { idempotencyKey: "k", acceptWarnings: true })).toMatchObject({ replayed: true, comment: { id: "comment-2" } });
      expect(base.comments.get("1")).toHaveLength(2);
    });

    it("leaves the key blocked when nothing is found, until the caller releases it", async () => {
      const { work, plan, base } = await attempt(false);
      expect(await work.reconcileComment(plan, { idempotencyKey: "k" })).toMatchObject({ status: "unknown", candidates: [{ id: "comment-1" }] });
      expect(await work.reconcileComment(await work.prepareComment("1", { body: "Never posted" }))).toEqual({ status: "not_found" });
      await expect(work.commit(plan, { idempotencyKey: "k", acceptWarnings: true })).rejects.toMatchObject({ details: { earlierAttempt: true } });
      expect(await work.releaseUnknown(await work.prepareComment("1", { body: "Other" }), "k")).toBe(false);
      expect(await work.releaseUnknown(plan, "k")).toBe(true);
      expect(await work.releaseUnknown(plan, "k")).toBe(false);
      expect((await work.commit(plan, { idempotencyKey: "k", acceptWarnings: true })).replayed).toBe(false);
      expect(base.comments.get("1")).toHaveLength(2);
    });

    it("only reports a comment that the plan already lists", async () => {
      const { work } = await attempt(true);
      const later = await work.prepareComment("1", { body: "Hi" }, { checkDuplicates: true });
      expect(await work.reconcileComment(later, { idempotencyKey: "k" })).toMatchObject({ status: "unknown", candidates: [{ id: "comment-2" }, { id: "comment-1" }] });
      await expect(work.commit(later, { idempotencyKey: "k", acceptWarnings: true })).rejects.toBeInstanceOf(WorkAmbiguousCommitError);
    });

    it("needs a later time when the plan does not know the older comments", async () => {
      let now = "2026-01-01T00:00:00.000Z";
      const adapter = memoryWorkAdapter({ now: () => new Date(now), items: [workItemFixture({ id: "1" })] });
      const work = createWorkClient({ adapter: signed(adapter) });
      await adapter.addComment("1", { body: "Hi" });
      const plan = await work.prepareComment("1", { body: "Hi" });
      expect((await work.reconcileComment(plan)).status).toBe("unknown");
      now = "2026-01-01T00:00:01.000Z";
      await adapter.addComment("1", { body: "Hi" });
      expect(await work.reconcileComment(plan)).toMatchObject({ status: "applied", result: { comment: { id: "comment-2" } } });
    });

    it("works with a store that cannot settle keys, but does not pretend to release one", async () => {
      const inner = new MemoryIdempotencyStore();
      const store: IdempotencyStore = { acquire: (...args) => inner.acquire(...args), complete: (...args) => inner.complete(...args), abandon: (...args) => inner.abandon(...args) };
      const { work, plan } = await attempt(true, store);
      expect((await work.reconcileComment(plan, { idempotencyKey: "k" })).status).toBe("applied");
      await expect(work.releaseUnknown(plan, "k")).rejects.toBeInstanceOf(WorkUnsupportedError);
    });

    it("refuses altered plans and other actions", async () => {
      const work = createWorkClient({ adapter: memory() });
      const plan = await work.prepareComment("1", { body: "Hi" });
      await expect(work.reconcileComment({ ...plan, summary: "x" })).rejects.toThrow("modified after preparation");
      await expect(work.reconcileComment(await work.prepareCreate({ title: "x" }) as never)).rejects.toThrow("Only comments");
    });
  });
});
