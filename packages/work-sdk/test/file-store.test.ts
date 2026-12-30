import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkClient } from "../src/client.js";
import { WorkAmbiguousCommitError, WorkConflictError, WorkInFlightError, WorkValidationError } from "../src/errors.js";
import { defaultStateDirectory, FileIdempotencyStore } from "../src/file-store.js";
import type { CommitResult, IdempotencyAcquireResult } from "../src/index.js";
import { memoryWorkAdapter, workItemFixture } from "../src/testing.js";
import { signed } from "./signed.js";

// Two stores on one directory stand for two processes. scripts/pack-smoke.mjs repeats the race and the crash with real ones.

const DAY = 24 * 60 * 60 * 1_000;
const PERIOD = 30 * DAY;
let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "work-sdk-store-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });

const open = (options: { scope?: string; expiresAfterMs?: number } = {}) => new FileIdempotencyStore({ scope: "github:acme/web", directory, ...options });
const lease = (result: IdempotencyAcquireResult): string => {
  if (result.status !== "acquired") throw new Error(`expected a claim, got ${result.status}`);
  return result.leaseId;
};
const receipt = (body = "Secret text"): CommitResult => ({
  action: "comment", replayed: false, committedAt: "2026-01-02T00:00:00.000Z", item: workItemFixture({ id: "7", title: "Secret title", raw: "payload" }),
  comment: { id: "c1", body, createdAt: "2026-01-02T00:00:00.000Z", url: "https://example.com/c1", author: { id: "sam", displayName: "Sam", provider: "memory" }, raw: "payload" },
});
const files = () => readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name !== "work-sdk-idempotency").map((entry) => join(entry.parentPath, entry.name));
const root = () => join(directory, "idempotency-v1");
const periods = () => readdirSync(root()).filter((name) => /^\d+$/.test(name)).sort();
const at = (time: number) => vi.spyOn(Date, "now").mockReturnValue(time);
/** A moment well inside a period, so that a test never crosses a boundary by accident. */
const NOON = 700 * PERIOD + 10 * DAY;
const editClaim = (change: Record<string, unknown>) => {
  const path = files().find((name) => name.endsWith(".claim"))!;
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...change }));
};
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

describe("claims", () => {
  it("gives a key to one store and shows the others what happened", () => {
    const [first, second] = [open(), open()];
    const id = lease(first.acquire("k", "intent"));
    expect(second.acquire("k", "intent")).toEqual({ status: "in-flight" });
    expect(second.acquire("k", "other")).toEqual({ status: "conflict" });
    expect(open({ scope: "github:acme/api" }).acquire("k", "intent").status).toBe("acquired");
    first.complete("k", id, receipt());
    expect(second.acquire("k", "intent")).toEqual({ status: "recorded", reference: {
      action: "comment", itemId: "7", committedAt: "2026-01-02T00:00:00.000Z", comment: { id: "c1", createdAt: "2026-01-02T00:00:00.000Z", url: "https://example.com/c1" },
    } });
    expect(second.acquire("k", "other")).toEqual({ status: "conflict" });
  });

  it("frees a released key for any content, again and again", () => {
    const store = open();
    for (let round = 0; round < 5; round++) store.abandon("k", lease(store.acquire("k", `intent ${round}`)), "retryable");
    expect(store.acquire("k", "last").status).toBe("acquired");
    expect(open().acquire("k", "last").status).toBe("in-flight");
  });

  it("keeps an unknown outcome until it is settled", () => {
    const [first, second] = [open(), open()];
    first.abandon("k", lease(first.acquire("k", "intent")), "ambiguous");
    expect(second.acquire("k", "intent")).toEqual({ status: "ambiguous" });
    expect(second.resolve("k", "other")).toBe(false);
    expect(second.resolve("k", "intent", receipt())).toBe(true);
    expect(first.resolve("k", "intent")).toBe(false);
    expect(first.acquire("k", "intent").status).toBe("recorded");
    first.abandon("free", lease(first.acquire("free", "intent")), "ambiguous");
    expect(second.resolve("free", "intent")).toBe(true);
    expect(first.acquire("free", "new intent").status).toBe("acquired");
    expect(second.resolve("never used", "intent")).toBe(false);
  });

  it("does not let a slow owner touch the claim that followed its own", () => {
    const [slow, next] = [open(), open()];
    at(NOON);
    const old = lease(slow.acquire("k", "intent"));
    at(NOON + 16 * 60_000);
    expect(next.acquire("k", "intent")).toEqual({ status: "ambiguous" });
    expect(next.resolve("k", "intent")).toBe(true);
    const current = lease(next.acquire("k", "intent"));
    expect(() => slow.complete("k", old, receipt())).toThrow("no longer active");
    slow.abandon("k", old, "retryable");
    slow.abandon("k", old, "ambiguous");
    expect(slow.acquire("k", "intent")).toEqual({ status: "in-flight" });
    next.complete("k", current, receipt());
    expect(slow.acquire("k", "intent").status).toBe("recorded");
  });

  it("accepts the receipt of an owner that was only slow", () => {
    const [slow, other] = [open(), open()];
    at(NOON);
    const id = lease(slow.acquire("k", "intent"));
    at(NOON + 16 * 60_000);
    expect(other.acquire("k", "intent")).toEqual({ status: "ambiguous" });
    slow.complete("k", id, receipt());
    expect(other.acquire("k", "intent").status).toBe("recorded");
    expect(other.resolve("k", "intent")).toBe(false);
  });

  it("rejects invented and foreign leases", () => {
    const store = open();
    const id = lease(store.acquire("k", "intent"));
    for (const wrong of ["invented", "", `${id}x`, "1.2.3"]) expect(() => store.complete("k", wrong, receipt())).toThrow("no longer active");
    expect(() => store.complete("other", id, receipt())).toThrow("no longer active");
    store.complete("k", id, receipt());
    expect(() => store.complete("k", id, receipt())).toThrow("no longer active");
  });
});

describe("a crash", () => {
  it("leaves an unknown outcome once the process is gone", () => {
    open().acquire("k", "intent");
    editClaim({ pid: deadPid() });
    expect(open().acquire("k", "intent")).toEqual({ status: "ambiguous" });
    // A process on another machine cannot be checked, so its claim counts until the time is over.
    editClaim({ host: "elsewhere" });
    expect(open().acquire("k", "intent")).toEqual({ status: "in-flight" });
    const real = Date.now();
    at(real + 16 * 60_000);
    expect(open().acquire("k", "intent")).toEqual({ status: "ambiguous" });
  });

  it("never frees a key because of half a file", () => {
    const store = open();
    const id = lease(store.acquire("k", "intent"));
    store.complete("k", id, receipt());
    writeFileSync(files().find((name) => name.endsWith(".settled"))!, '{"state":');
    expect(store.acquire("k", "intent")).toEqual({ status: "in-flight" });
    writeFileSync(files().find((name) => name.endsWith(".claim"))!, "");
    expect(store.acquire("k", "intent")).toEqual({ status: "in-flight" });
    const real = Date.now();
    at(real + 16 * 60_000);
    expect(store.acquire("k", "intent")).toEqual({ status: "ambiguous" });
    // Nobody can prove any more what it stood for, but a person can clear it.
    expect(store.resolve("k", "intent", receipt())).toBe(false);
    expect(store.resolve("k", "intent")).toBe(true);
    expect(store.resolve("k", "intent")).toBe(false);
    expect(store.acquire("k", "intent").status).toBe("acquired");
  });

  it("does not wait forever for a record that is a broken link", () => {
    open().acquire("k", "intent");
    const path = files()[0]!;
    rmSync(path);
    // A Windows junction can point to a missing directory without symlink privileges.
    symlinkSync(join(directory, "missing"), path, process.platform === "win32" ? "junction" : "file");
    expect(open().acquire("k", "intent")).toEqual({ status: "in-flight" });
    const real = Date.now();
    at(real + 16 * 60_000);
    expect(open().acquire("k", "intent")).toEqual({ status: "ambiguous" });
    expect(open().resolve("k", "intent")).toBe(true);
    expect(open().acquire("k", "intent").status).toBe("acquired");
  });

  it("ignores temporary files", () => {
    const store = open();
    store.abandon("k", lease(store.acquire("k", "intent")), "retryable");
    expect(files().some((name) => name.endsWith(".tmp"))).toBe(false);
    writeFileSync(`${files()[0]}.left.tmp`, "{");
    expect(store.acquire("k", "intent").status).toBe("acquired");
  });
});

describe("time", () => {
  it("forgets a key after its lifetime, also when the outcome was unknown", () => {
    const store = open({ expiresAfterMs: DAY });
    at(NOON);
    store.complete("done", lease(store.acquire("done", "intent")), receipt());
    store.abandon("unknown", lease(store.acquire("unknown", "intent")), "ambiguous");
    at(NOON + DAY);
    expect(store.acquire("done", "intent").status).toBe("recorded");
    expect(store.acquire("unknown", "intent").status).toBe("ambiguous");
    at(NOON + DAY + 1);
    expect(store.acquire("done", "intent").status).toBe("acquired");
    expect(store.acquire("unknown", "intent").status).toBe("acquired");
  });

  it("finds a key of the previous period and deletes only older directories", () => {
    const end = 700 * PERIOD - 1;
    at(end);
    open().complete("k", lease(open().acquire("k", "intent")), receipt());
    at(end + PERIOD);
    expect(open().acquire("k", "intent").status).toBe("recorded");
    at(end + PERIOD + 1);
    expect(open().acquire("k", "intent").status).toBe("acquired");
    expect(periods()).toEqual(["701"]);
    at(end + 2 * PERIOD + 1);
    open().acquire("other", "intent");
    expect(periods()).toEqual(["701", "702"]);
  });

  it("deletes only records that it wrote", () => {
    mkdirSync(join(directory, "42"));
    writeFileSync(join(directory, "42", "keep"), "data");
    at(NOON);
    open().acquire("k", "intent");
    const [old] = periods();
    writeFileSync(join(root(), old!, "keep"), "data");
    at(NOON + 3 * PERIOD);
    open().acquire("k", "intent");
    expect(readFileSync(join(directory, "42", "keep"), "utf8")).toBe("data");
    expect(readdirSync(join(root(), old!))).toEqual(["keep"]);
  });

  it("deletes nothing in a directory that it did not make", () => {
    const foreign = join(root(), "42", `${"a".repeat(64)}.0.claim`);
    mkdirSync(join(root(), "42"), { recursive: true });
    writeFileSync(foreign, "{}");
    at(NOON);
    expect(open().acquire("k", "intent").status).toBe("acquired");
    expect(existsSync(foreign)).toBe(true);
  });

  it("does not give a key to two processes that see different periods", () => {
    const boundary = 700 * PERIOD;
    at(boundary);
    lease(open().acquire("k", "intent"));
    // The clock of this one was read just before the change.
    at(boundary - 1);
    expect(open().acquire("k", "intent")).toEqual({ status: "in-flight" });
    at(boundary);
    expect(open().acquire("k", "intent")).toEqual({ status: "in-flight" });
  });

  it.each([0, 59_999, 31 * DAY, Number.NaN])("rejects the lifetime %s", (expiresAfterMs) => {
    expect(() => open({ expiresAfterMs })).toThrow(WorkValidationError);
  });
});

describe("files", () => {
  it("contain no key, title, text, author, or payload, and belong to the user", () => {
    const store = open({ scope: "github:acme/secret-repo" });
    store.complete("deploy-key", lease(store.acquire("deploy-key", "intent")), receipt());
    const content = files().map((name) => name + readFileSync(name, "utf8")).join("\n");
    for (const word of ["deploy-key", "secret-repo", "Secret title", "Secret text", "Sam", "payload"]) expect(content).not.toContain(word);
    // Node's mode bits do not describe Windows ACLs.
    if (process.platform !== "win32") for (const name of files()) expect(statSync(name).mode & 0o077).toBe(0);
  });

  it("reports an unusable directory before anything is sent", async () => {
    // Windows ignores POSIX directory modes and root can write through them.
    const useMode = process.platform !== "win32" && process.getuid?.() !== 0;
    if (useMode) chmodSync(directory, 0o500);
    else writeFileSync(root(), "a file in place of the store directory");
    const adapter = memoryWorkAdapter();
    const work = createWorkClient({ adapter, idempotencyStore: open() });
    await expect(work.commit(await work.prepareCreate({ title: "x" }), { idempotencyKey: "k" })).rejects.toThrow(/WORK_SDK_STATE_DIR/);
    if (useMode) chmodSync(directory, 0o700);
    expect(adapter.calls).toEqual([]);
  });

  it("are where the operating system expects them", () => {
    expect(defaultStateDirectory({ XDG_STATE_HOME: "/state" }, "linux")).toBe(join("/state", "work-sdk"));
    expect(defaultStateDirectory({ XDG_STATE_HOME: "relative" }, "linux")).toMatch(/\.local.state.work-sdk$/);
    expect(defaultStateDirectory({}, "darwin")).toMatch(/Library.Application Support.work-sdk$/);
    expect(defaultStateDirectory({ LOCALAPPDATA: "C:\\Local" }, "win32")).toBe(join("C:\\Local", "work-sdk"));
    expect(defaultStateDirectory({ WORK_SDK_STATE_DIR: " /mine ", XDG_STATE_HOME: "/state" }, "linux")).toBe("/mine");
  });

  it("need a scope", () => expect(() => open({ scope: " " })).toThrow(WorkValidationError));
});

describe("with a client", () => {
  const setup = () => {
    const adapter = memoryWorkAdapter({ now: () => new Date(), items: [workItemFixture({ id: "1", identifier: "MEM-1", title: "First" })] });
    return { adapter, first: createWorkClient({ adapter, idempotencyStore: open() }), second: createWorkClient({ adapter, idempotencyStore: open() }) };
  };

  it("builds the receipt of another process from the current item", async () => {
    const { adapter, first, second } = setup();
    const plan = await first.prepareComment("1", { body: "Hi" });
    const original = await first.commit(plan, { idempotencyKey: "k" });
    await adapter.update("1", { title: "Renamed later" });
    expect(await second.commit(plan, { idempotencyKey: "k" })).toEqual({
      action: "comment", replayed: true, committedAt: original.committedAt, item: expect.objectContaining({ title: "Renamed later" }),
      comment: { id: original.comment.id, body: "Hi", createdAt: original.comment.createdAt },
    });
    await expect(second.commit(await second.prepareComment("1", { body: "Other" }), { idempotencyKey: "k" })).rejects.toBeInstanceOf(WorkConflictError);
    const create = await first.prepareCreate({ title: "New" });
    const created = await first.commit(create, { idempotencyKey: "c" });
    expect(await second.commit(create, { idempotencyKey: "c" })).toMatchObject({ action: "create", replayed: true, item: { id: created.item.id } });
    expect(adapter.calls.filter((call) => ["create", "addComment"].includes(call.operation))).toHaveLength(2);
  });

  it("lets one of many commits write", async () => {
    const { adapter, first } = setup();
    const plan = await first.prepareCreate({ title: "New" });
    const outcomes = await Promise.allSettled(Array.from({ length: 10 }, () => createWorkClient({ adapter, idempotencyStore: open() }).commit(plan, { idempotencyKey: "k" })));
    for (const outcome of outcomes) if (outcome.status === "rejected") expect(outcome.reason).toBeInstanceOf(WorkInFlightError);
    expect(adapter.calls.filter((call) => call.operation === "create")).toHaveLength(1);
  });

  it("settles the unknown comment of another process", async () => {
    const { adapter, second } = setup();
    const lossy = createWorkClient({ adapter: { ...adapter, addComment: async (id, input) => { await adapter.addComment(id, input); throw new Error("socket closed"); } }, idempotencyStore: open() });
    const plan = await lossy.prepareComment("1", { body: "Hi" }, { checkDuplicates: true });
    await expect(lossy.commit(plan, { idempotencyKey: "k" })).rejects.toBeInstanceOf(WorkAmbiguousCommitError);
    expect(await createWorkClient({ adapter: signed(adapter), idempotencyStore: open() }).reconcileComment(plan, { idempotencyKey: "k" })).toMatchObject({ status: "applied" });
    expect(await second.commit(plan, { idempotencyKey: "k" })).toMatchObject({ replayed: true, comment: { id: "comment-1" } });
  });
});

it("creates nothing before the first key", () => {
  const unused = join(directory, "unused");
  void new FileIdempotencyStore({ scope: "x", directory: unused });
  expect(existsSync(unused)).toBe(false);
});
