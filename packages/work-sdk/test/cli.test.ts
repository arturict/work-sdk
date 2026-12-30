import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, connect, type Env, itemId, selectProvider } from "../src/cli/connection.js";
import { FileIdempotencyStore } from "../src/cli/file-store.js";
import type { CliIo } from "../src/cli/io.js";
import { safeText } from "../src/cli/render.js";
import { EXIT } from "../src/cli/failure.js";
import { runCli } from "../src/cli/run.js";
import type { CommitResult } from "../src/index.js";
import { workItemFixture } from "../src/testing.js";

const TOKEN = "ghp_test_not_a_real_token";
const GITHUB: Env = { GITHUB_REPOSITORY: "acme/web", GITHUB_TOKEN: TOKEN };

let state: string;
beforeEach(() => { state = mkdtempSync(join(tmpdir(), "work-sdk-cli-")); });
afterEach(() => { rmSync(state, { recursive: true, force: true }); });

async function run(argv: string[], options: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    env: {},
    stdout: (value) => out.push(value),
    stderr: (value) => err.push(value),
    readStdin: async () => "from stdin",
    ...options,
  });
  const stdout = out.join("\n");
  return { code, stdout, stderr: err.join("\n"), json: () => JSON.parse(stdout) as Record<string, any> };
}

/** A GitHub that keeps one issue, counts writes, and can lose the response of the next one. */
function fakeGitHub() {
  const issue = {
    id: 9, number: 12, title: "Broken login", body: "Steps", state: "open", state_reason: null as string | null,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", html_url: "https://github.com/acme/web/issues/12",
    labels: [], assignees: [],
  };
  const writes: string[] = [];
  const comments: Array<Record<string, unknown>> = [];
  const control = { loseNextWrite: false, dropNextWrite: false, refuseWrites: 0, issue, writes, comments };
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const method = init.method ?? "GET";
    if (method !== "GET") {
      writes.push(`${method} ${new URL(url).pathname}`);
      if (control.refuseWrites) return Response.json({ message: "no" }, { status: control.refuseWrites });
      if (control.dropNextWrite) {
        control.dropNextWrite = false;
        throw new TypeError("socket closed");
      }
      if (method === "PATCH") Object.assign(issue, JSON.parse(String(init.body)), { updated_at: "2026-01-02T00:00:00Z" });
      const comment = { id: 77 + comments.length, body: JSON.parse(String(init.body)).body, created_at: "2026-01-02T00:00:00Z" };
      if (url.endsWith("/comments")) comments.push(comment);
      if (control.loseNextWrite) {
        control.loseNextWrite = false;
        throw new TypeError("socket closed");
      }
      if (url.endsWith("/comments")) {
        return Response.json(comment, { status: 201 });
      }
    }
    if (url.includes("/comments?")) return Response.json(comments);
    return Response.json(url.includes("/issues?") ? [issue] : issue);
  };
  return { ...control, control, fetch };
}

describe("demo mode", () => {
  it("lists and reads without any configuration", async () => {
    const list = await run(["list", "--state", "open", "--demo"]);
    expect(list.code).toBe(EXIT.done);
    expect(list.stdout).toContain("DEMO-1");
    expect(list.stdout).not.toContain("DEMO-3");
    const item = await run(["get", "DEMO-1", "--demo", "--json"]);
    expect(item.json()).toMatchObject({ identifier: "DEMO-1", state: "started" });
  });

  it("runs every write command", async () => {
    const created = await run(["create", "--title", "New", "--label", "a", "--label", "b", "--priority", "high", "--demo", "--yes", "--json"]);
    expect(created.json()).toMatchObject({ status: "committed", demo: true, item: { identifier: "DEMO-4", priority: "high" } });
    const updated = await run(["update", "DEMO-1", "--state", "completed", "--clear-labels", "--demo", "--yes", "--json"]);
    expect(updated.json()).toMatchObject({ status: "committed", item: { state: "completed", labels: [] } });
    const commented = await run(["comment", "DEMO-1", "--body-file", "-", "--demo", "--yes", "--json"]);
    expect(commented.json()).toMatchObject({ status: "committed", comment: { body: "from stdin" } });
  });

  it("offers paging", async () => {
    const page = await run(["list", "--limit", "1", "--demo"]);
    expect(page.stdout).toContain("--cursor memory:1");
    expect((await run(["list", "--query", "nothing matches", "--demo"])).stdout).toBe("No matching items.");
  });
});

describe("write confirmation", () => {
  it("shows the diff and writes nothing without a confirmation", async () => {
    const github = fakeGitHub();
    const result = await run(["update", "12", "--title", "Fixed login"], { env: GITHUB, fetch: github.fetch });
    expect(result.code).toBe(EXIT.unconfirmed);
    expect(result.stdout).toMatch(/title\n {4}- Broken login\n {4}\+ Fixed login/);
    expect(result.stdout).toContain("Nothing was written. To apply it, add --yes --expect-plan ");
    expect(github.writes).toEqual([]);
  });

  it("asks on a terminal and respects both answers", async () => {
    const github = fakeGitHub();
    const no = await run(["comment", "12", "--body", "Hello"], { env: GITHUB, fetch: github.fetch, confirm: async () => false });
    expect(no.code).toBe(EXIT.unconfirmed);
    expect(github.writes).toEqual([]);
    const confirm = vi.fn(async () => true);
    const yes = await run(["comment", "12", "--body", "Hello"], { env: GITHUB, fetch: github.fetch, confirm });
    expect(yes.code).toBe(EXIT.done);
    expect(confirm).toHaveBeenCalledOnce();
    expect(github.writes).toEqual(["POST /repos/acme/web/issues/12/comments"]);
  });

  it("never prompts with --json and never writes with --dry-run", async () => {
    const github = fakeGitHub();
    const confirm = vi.fn(async () => true);
    const json = await run(["update", "12", "--title", "X", "--json"], { env: GITHUB, fetch: github.fetch, confirm });
    expect(json.code).toBe(EXIT.unconfirmed);
    expect(json.json()).toMatchObject({ status: "unconfirmed", changes: [{ field: "title", before: "Broken login", after: "X" }] });
    const dry = await run(["update", "12", "--title", "X", "--dry-run", "--yes"], { env: GITHUB, fetch: github.fetch, confirm });
    expect(dry.code).toBe(EXIT.done);
    expect(confirm).not.toHaveBeenCalled();
    expect(github.writes).toEqual([]);
  });

  it("applies exactly the previewed revision or nothing", async () => {
    const github = fakeGitHub();
    const io = { env: GITHUB, fetch: github.fetch };
    const { revision } = (await run(["update", "12", "--title", "X", "--json"], io)).json();
    github.issue.title = "Edited by someone else";
    const stale = await run(["update", "12", "--title", "X", "--yes", "--expect-revision", revision], io);
    expect(stale.code).toBe(EXIT.conflict);
    expect(stale.stderr).toContain("changed since the preview");
    expect(github.writes).toEqual([]);
    const fresh = (await run(["update", "12", "--title", "X", "--json"], io)).json().revision;
    expect((await run(["update", "12", "--title", "X", "--yes", "--expect-revision", fresh], io)).code).toBe(EXIT.done);
    expect(github.issue.title).toBe("X");
  });

  it("does not send an update that changes nothing", async () => {
    const github = fakeGitHub();
    const result = await run(["update", "12", "--title", "Broken login", "--yes", "--json"], { env: GITHUB, fetch: github.fetch });
    expect(result.json()).toMatchObject({ status: "unchanged" });
    expect(github.writes).toEqual([]);
  });

  it("needs --accept-warnings when the provider would ignore a field", async () => {
    const github = fakeGitHub();
    const result = await run(["update", "12", "--priority", "high", "--yes"], { env: GITHUB, fetch: github.fetch });
    expect(result.code).toBe(EXIT.unconfirmed);
    expect(result.stdout).toContain("github does not support priority");
    expect(result.stdout).toContain("--yes --accept-warnings");
    expect(github.writes).toEqual([]);
  });

  it("reports an unknown outcome with its cause", async () => {
    const github = fakeGitHub();
    github.control.dropNextWrite = true;
    const result = await run(["comment", "12", "--body", "Hi", "--yes", "--json"], { env: GITHUB, fetch: github.fetch });
    expect(result.code).toBe(EXIT.ambiguous);
    expect(result.json()).toMatchObject({ error: { code: "ambiguous", cause: { code: "network" } } });
  });
});

describe("--idempotency-key", () => {
  it("does not repeat a write in a later process", async () => {
    const github = fakeGitHub();
    const io = { env: { ...GITHUB, WORK_SDK_STATE_DIR: state }, fetch: github.fetch };
    const command = ["comment", "12", "--body", "Deployed", "--yes", "--json", "--idempotency-key", "deploy-7"];
    expect((await run(command, io)).json()).toMatchObject({ status: "committed" });
    expect((await run(command, io)).json()).toMatchObject({ status: "replayed", comment: { body: "Deployed" } });
    expect(github.writes).toHaveLength(1);
    const other = await run(command.map((part) => (part === "Deployed" ? "Different" : part)), io);
    expect(other.code).toBe(EXIT.conflict);
    // The same key in another repository is a different business event.
    github.comments.length = 0;
    const elsewhere = await run(command, { ...io, env: { ...io.env, GITHUB_REPOSITORY: "acme/api" } });
    expect(elsewhere.json()).toMatchObject({ status: "committed" });
  });

  it("blocks a retry after a lost response until the caller decides", async () => {
    const github = fakeGitHub();
    const io = { env: { ...GITHUB, WORK_SDK_STATE_DIR: state }, fetch: github.fetch };
    const command = ["comment", "12", "--body", "Once", "--yes", "--idempotency-key", "k"];
    github.control.dropNextWrite = true;
    const lost = await run([...command, "--retry-unknown"], io);
    // The flag is about an earlier run. It does not send twice in this one.
    expect(lost.code).toBe(EXIT.ambiguous);
    expect(lost.stderr).toContain("--retry-unknown");
    expect((await run(command, io)).code).toBe(EXIT.ambiguous);
    expect(github.writes).toHaveLength(1);
    expect((await run([...command, "--retry-unknown"], io)).code).toBe(EXIT.done);
    expect(github.writes).toHaveLength(2);
    expect((await run(["comment", "12", "--body", "Once", "--yes", "--retry-unknown"], io)).code).toBe(EXIT.usage);
  });

  it("finds a comment whose response was lost, in the same run and in a later one", async () => {
    const github = fakeGitHub();
    const io = { env: { ...GITHUB, WORK_SDK_STATE_DIR: state }, fetch: github.fetch };
    const command = ["comment", "12", "--body", "Once", "--yes", "--json", "--idempotency-key", "k"];
    github.control.loseNextWrite = true;
    const found = await run(command, io);
    expect(found).toMatchObject({ code: EXIT.done });
    expect(found.json()).toMatchObject({ status: "committed", recovered: true, comment: { id: "77" } });
    expect((await run(command, io)).json()).toMatchObject({ status: "replayed", comment: { id: "77" } });
    // The comment becomes visible only after the first run gave up.
    const late = ["comment", "12", "--body", "Late", "--yes", "--json", "--idempotency-key", "late"];
    github.control.dropNextWrite = true;
    expect((await run(late, io)).code).toBe(EXIT.ambiguous);
    github.comments.push({ id: 90, body: "Late", created_at: "2026-01-03T00:00:00Z" });
    expect((await run([...late, "--accept-warnings"], io)).code).toBe(EXIT.ambiguous);
    expect((await run(late, io)).json()).toMatchObject({ status: "replayed", recovered: true, comment: { id: "90" } });
    expect(github.writes).toHaveLength(2);
  });

  it("frees the key after a refusal", async () => {
    const github = fakeGitHub();
    const io = { env: { ...GITHUB, WORK_SDK_STATE_DIR: state }, fetch: github.fetch };
    const command = ["comment", "12", "--body", "Once", "--yes", "--json", "--idempotency-key", "k"];
    github.control.refuseWrites = 403;
    const refused = await run(command, io);
    expect(refused).toMatchObject({ code: EXIT.failed });
    expect(refused.json().error).toMatchObject({ code: "authorization", status: 403, advice: "Nothing was written." });
    github.control.refuseWrites = 0;
    expect((await run(command, io)).json().status).toBe("committed");
  });

  it("stores private files without provider payloads or credentials", async () => {
    const github = fakeGitHub();
    await run(["comment", "12", "--body", "Hi", "--yes", "--idempotency-key", "k"], { env: { ...GITHUB, WORK_SDK_STATE_DIR: state }, fetch: github.fetch });
    const [file, ...rest] = readdirSync(state);
    expect(rest).toEqual([]);
    const content = readFileSync(join(state, file!), "utf8");
    expect(content).not.toContain(TOKEN);
    expect(content).not.toContain('"raw"');
    if (process.platform !== "win32") expect(statSync(join(state, file!)).mode & 0o077).toBe(0);
  });

  it("gives one of two competing processes the claim and keeps crashed claims", () => {
    const first = new FileIdempotencyStore(state, "github:acme/web");
    const second = new FileIdempotencyStore(state, "github:acme/web");
    const claim = first.acquire("k", "intent");
    expect(claim.status).toBe("acquired");
    expect(second.acquire("k", "intent")).toEqual({ status: "in-flight" });
    expect(second.acquire("k", "other intent")).toEqual({ status: "conflict" });
    expect(() => second.complete("k", "not the lease", {} as CommitResult)).toThrow("no longer active");
    writeFileSync(first.pathFor("torn"), "");
    expect(second.acquire("torn", "intent")).toEqual({ status: "in-flight" });
    if (claim.status === "acquired") first.abandon("k", claim.leaseId, "retryable");
    expect(second.acquire("k", "other intent").status).toBe("acquired");
  });
});

describe("comments", () => {
  it("prints comments and pages through them", async () => {
    const github = fakeGitHub();
    const io = { env: GITHUB, fetch: github.fetch };
    expect((await run(["comments", "12"], io)).stdout).toBe("No comments.");
    github.comments.push({ id: 1, body: "Old\u001b[2K", created_at: "2026-01-01T00:00:00Z" }, { id: 2, body: "New", created_at: "2026-01-02T00:00:00Z", user: { id: 1, login: "sam" } });
    const shown = await run(["comments", "acme/web#12", "--limit", "5"], io);
    expect(shown.stdout).toMatch(/^sam {2}2026-01-02T00:00:00Z\n {2}New\n\nUnknown author/);
    expect(shown.stdout).not.toContain("\u001b");
    const json = (await run(["comments", "12", "--json"], io)).json();
    expect(json.items.map((comment: { id: string }) => comment.id)).toEqual(["2", "1"]);
    expect(json.items[0]).not.toHaveProperty("raw");
  });

  it("does not repeat an existing comment without --accept-warnings", async () => {
    const github = fakeGitHub();
    const io = { env: GITHUB, fetch: github.fetch };
    const command = ["comment", "12", "--body", "Deployed", "--yes"];
    expect((await run(command, io)).code).toBe(EXIT.done);
    const refused = await run([...command, "--json"], io);
    expect(refused.code).toBe(EXIT.unconfirmed);
    expect(refused.json()).toMatchObject({ warnings: [{ code: "possible_duplicate" }], duplicates: [{ id: "77" }] });
    expect(github.writes).toHaveLength(1);
    expect((await run([...command, "--accept-warnings"], io)).code).toBe(EXIT.done);
    expect(github.writes).toHaveLength(2);
  });

  it("asks the key before the duplicate check, and frees a key that was refused", async () => {
    const github = fakeGitHub();
    const io = { env: { ...GITHUB, WORK_SDK_STATE_DIR: state }, fetch: github.fetch };
    const command = (key: string) => ["comment", "12", "--body", "Deployed", "--yes", "--json", "--idempotency-key", key];
    expect((await run(command("a"), io)).json().status).toBe("committed");
    expect((await run(command("a"), io)).json().status).toBe("replayed");
    const refused = await run(command("b"), io);
    expect(refused).toMatchObject({ code: EXIT.unconfirmed });
    expect(refused.json().status).toBe("unconfirmed");
    expect((await run([...command("b"), "--accept-warnings"], io)).json().status).toBe("committed");
    expect(github.writes).toHaveLength(2);
  });
});

describe("configuration", () => {
  const complete: Record<string, Env> = {
    github: GITHUB,
    gitlab: { GITLAB_PROJECT: "acme/web", GITLAB_TOKEN: "glpat-not-real" },
    linear: { LINEAR_API_KEY: "lin_not_real" },
    jira: { JIRA_BASE_URL: "https://acme.atlassian.net/", JIRA_EMAIL: "a@example.com", JIRA_API_TOKEN: "not-real" },
    "azure-devops": { AZURE_DEVOPS_ORGANIZATION: "acme", AZURE_DEVOPS_PROJECT: "Platform", AZURE_DEVOPS_PAT: "not-real" },
  };

  it.each(Object.entries(complete))("detects %s from its variables", (provider, env) => {
    const connection = connect(env);
    expect(connection.adapter.provider).toBe(provider);
    expect(connection.scope.startsWith(provider)).toBe(true);
    for (const value of Object.values(env).filter((entry) => /not[-_]real/.test(entry!))) expect(connection.scope).not.toContain(value);
  });

  it("accepts the alternative names", () => {
    expect(connect({ GITHUB_OWNER: "acme", GITHUB_REPO: "web", GH_TOKEN: "x" })).toMatchObject({ scope: "github:acme/web" });
    expect(connect({ GITHUB_OWNER: "acme", GITHUB_REPO: "web", GH_TOKEN: "x" }).readOnlyReason).toBeUndefined();
    expect(connect({ GITLAB_PROJECT: "1", GITLAB_OAUTH_TOKEN: "x" }).adapter.provider).toBe("gitlab");
    expect(connect({ JIRA_BASE_URL: "https://x.example", JIRA_ACCESS_TOKEN: "x" }).adapter.provider).toBe("jira");
  });

  it("refuses to guess and says what is missing", () => {
    expect(() => connect({ ...complete.github, ...complete.linear })).toThrow(/Several providers.*github, linear/);
    expect(connect({ ...complete.github, ...complete.linear, WORK_SDK_PROVIDER: "linear" }).adapter.provider).toBe("linear");
    expect(() => connect({})).toThrow(ConfigError);
    expect(() => connect({ GITLAB_TOKEN: "x" })).toThrow("GitLab still needs GITLAB_PROJECT.");
    expect(() => connect({ GITHUB_TOKEN: "x", GITHUB_REPOSITORY: "  " })).toThrow("GITHUB_REPOSITORY (owner/repo)");
    expect(() => connect({ GITHUB_REPOSITORY: "acme" })).toThrow("must look like owner/repo");
    expect(() => selectProvider({}, "trello")).toThrow('Unknown provider "trello"');
  });

  it("maps printed identifiers back to ids and rejects other repositories", () => {
    const connection = connect(GITHUB);
    expect(itemId(connection, "acme/web#12")).toBe("12");
    expect(itemId(connection, "#12")).toBe("12");
    expect(itemId(connection, "12")).toBe("12");
    expect(() => itemId(connection, "acme/api#12")).toThrow("outside the configured acme/web");
    expect(itemId(connect(complete["azure-devops"]!), "Platform#7")).toBe("7");
    expect(itemId(connect(complete.linear!), "ENG-7")).toBe("ENG-7");
  });

  it("disables writes for read-only setups", async () => {
    const github = fakeGitHub();
    const locked = await run(["comment", "12", "--body", "x", "--yes"], { env: { ...GITHUB, WORK_SDK_READ_ONLY: "1" }, fetch: github.fetch });
    expect(locked.code).toBe(EXIT.usage);
    const anonymous = await run(["comment", "12", "--body", "x", "--yes"], { env: { GITHUB_REPOSITORY: "acme/web" }, fetch: github.fetch });
    expect(anonymous.stderr).toContain("GITHUB_TOKEN is not set");
    expect(github.writes).toEqual([]);
  });
});

describe("doctor", () => {
  it("lists every variable when nothing is configured", async () => {
    const result = await run(["doctor", "--json"]);
    expect(result.code).toBe(EXIT.usage);
    expect(new Set(result.json().variables.map((entry: { provider: string }) => entry.provider)).size).toBe(5);
  });

  it("confirms a working token without claiming write access", async () => {
    const result = await run(["doctor"], { env: GITHUB, fetch: fakeGitHub().fetch });
    expect(result.code).toBe(EXIT.done);
    expect(result.stdout).toContain("credentials were accepted");
    expect(result.stdout).toContain("Not tested");
    expect(result.stdout).not.toContain(TOKEN);
  });

  it("fails on a rejected token and never prints it, even if the provider echoes it", async () => {
    const env = { LINEAR_API_KEY: "lin_api_not_real" };
    const fetch = async () => Response.json({ errors: [{ message: "Bad key lin_api_not_real", extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 401 });
    for (const argv of [["doctor"], ["doctor", "--json"], ["list"], ["list", "--json"]]) {
      const result = await run(argv, { env, fetch });
      expect(result.code).toBe(EXIT.failed);
      expect(result.stdout + result.stderr).toContain("[redacted]");
      expect(result.stdout + result.stderr).not.toContain("lin_api_not_real");
    }
  });

  it("checks the Jira login, because Jira treats bad credentials as an anonymous search", async () => {
    const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "a@example.com", JIRA_API_TOKEN: "not-real-token" };
    const jira = (status: number) => async (input: string | URL | Request) =>
      String(input).endsWith("/myself") ? Response.json({}, { status }) : Response.json({ issues: [] });
    expect((await run(["doctor"], { env, fetch: jira(401) })).code).toBe(EXIT.failed);
    expect((await run(["doctor"], { env, fetch: jira(200) })).code).toBe(EXIT.done);
    expect((await run(["doctor"], { env, fetch: jira(403) })).code).toBe(EXIT.done);
  });
});

describe("usage", () => {
  it.each([
    [["launch"], 'Unknown command "launch"'],
    [["--demo", "list"], "Put the command first"],
    [["get", "--demo"], "exactly one item id"],
    [["list", "extra", "--demo"], 'Unexpected argument "extra"'],
    [["list", "--state", "paused", "--demo"], "--state must use"],
    [["list", "--limit", "0", "--demo"], "--limit must be"],
    [["create", "--demo"], "create needs --title"],
    [["create", "--title", "x", "--kind", "wish", "--demo"], "--kind must be one of"],
    [["update", "DEMO-1", "--demo"], "at least one field"],
    [["update", "DEMO-1", "--label", "x", "--clear-labels", "--demo"], "either --label or --clear-labels"],
    [["comment", "DEMO-1", "--demo"], "comment needs --body"],
    [["comment", "DEMO-1", "--body-file", "/does/not/exist", "--demo"], "Cannot read"],
    [["list", "--nope", "--demo"], "--nope"],
  ])("rejects %j", async (argv, message) => {
    const result = await run(argv);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toContain(message);
  });

  it("prints help and the version", async () => {
    expect(await run([])).toMatchObject({ code: EXIT.usage });
    expect((await run(["--help"])).stdout).toContain("Exit codes");
    expect((await run(["update", "--help"])).code).toBe(EXIT.done);
    expect((await run(["--version"])).code).toBe(EXIT.done);
  });

  it("reports provider errors as JSON on stdout", async () => {
    const result = await run(["get", "DEMO-99", "--demo", "--json"]);
    expect(result.code).toBe(EXIT.failed);
    expect(result.json()).toMatchObject({ error: { code: "not_found" } });
    expect(result.stderr).toBe("");
  });
});

it("makes hidden characters from other people visible in the diff", async () => {
  expect(safeText("a\u001b[2Kb\u202ec\r\nd\te")).toBe("a\\u{1b}[2Kb\\u{202e}c\nd\te");
  expect(safeText("👩‍💻")).toBe("👩‍💻");
  const github = fakeGitHub();
  github.issue.title = "\u001b[1A\u001b[2Khidden";
  const result = await run(["update", "12", "--title", "x"], { env: GITHUB, fetch: github.fetch });
  expect(result.stdout).not.toContain("\u001b");
});

it("maps canonical states in the memory adapter on update", async () => {
  const { memoryWorkAdapter } = await import("../src/testing.js");
  const adapter = memoryWorkAdapter({ items: [workItemFixture()] });
  expect(await adapter.update("item-1", { state: "completed" })).toMatchObject({ state: "completed", stateName: "completed" });
  expect(await adapter.update("item-1", { state: "Review" })).toMatchObject({ state: "unknown", stateName: "Review" });
});
