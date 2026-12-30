import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, type Env, redactor } from "../src/cli/connection.js";
import type { CliIo } from "../src/cli/io.js";
import { runCli } from "../src/cli/run.js";
import { createWorkClient } from "../src/client.js";
import { WorkError, WorkValidationError } from "../src/errors.js";
import { githubWorkAdapter } from "../src/github.js";
import { gitlabWorkAdapter } from "../src/gitlab.js";
import type { WorkFetch } from "../src/http.js";
import { memoryWorkAdapter, workItemFixture } from "../src/testing.js";
import { parseUnverifiedWebhook } from "../src/webhooks.js";

// Defects found by an independent review. Each test failed before its fix.

type Json = Record<string, any>;
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const run of cleanup.splice(0)) await run(); });

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const issue = { id: 1, number: 1, title: "One", body: "Text", state: "open", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "work-sdk-regression-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function cli(args: string[], env: Env, fetch?: WorkFetch): Promise<{ code: number; text: string; data: Json }> {
  const output: string[] = [];
  const io: CliIo = { env, stdout: (text) => output.push(text), stderr: (text) => output.push(text), readStdin: async () => "", ...(fetch ? { fetch } : {}) };
  const code = await runCli(args, io);
  const text = output.join("\n");
  let data: Json = {};
  try { data = JSON.parse(text) as Json; } catch { /* Plain text. */ }
  return { code, text, data };
}

const memory = () => memoryWorkAdapter({ items: [workItemFixture({ id: "1", identifier: "MEM-1", title: "First" })] });

describe("idempotency scope", () => {
  const github = () => {
    let posts = 0;
    const fetch: WorkFetch = async (url, init) => init?.method === "POST"
      ? reply({ id: ++posts, body: "Hi", created_at: "2026-01-01T00:00:00Z" })
      : reply(String(url).includes("/comments?") ? [] : issue);
    return { fetch, posts: () => posts };
  };
  const command = ["comment", "1", "--body", "Hi", "--yes", "--json", "--idempotency-key", "event"];

  it("ignores the casing of a repository and separates API hosts", async () => {
    const env = { GITHUB_TOKEN: "not-real", WORK_SDK_STATE_DIR: stateDirectory() };
    const { fetch, posts } = github();
    expect((await cli(command, { ...env, GITHUB_REPOSITORY: "Acme/Web" }, fetch)).data.status).toBe("committed");
    expect((await cli(command, { ...env, GITHUB_REPOSITORY: "acme/web" }, fetch)).data.status).toBe("replayed");
    expect(posts()).toBe(1);
    const other = { ...env, GITHUB_REPOSITORY: "acme/web", GITHUB_API_URL: "https://github.example.com/api/v3" };
    expect((await cli(command, other, fetch)).data.status).toBe("committed");
    expect(posts()).toBe(2);
  });

  it("covers the host of every provider that can be self-hosted", () => {
    const gitlab = { GITLAB_PROJECT: "Acme/Web", GITLAB_TOKEN: "not-real" };
    const key = (env: Env) => connect(env).storeScope;
    expect(key(gitlab)).toBe(key({ ...gitlab, GITLAB_PROJECT: "acme/web", GITLAB_API_BASE_URL: "https://GitLab.com/api/v4/" }));
    expect(key(gitlab)).not.toBe(key({ ...gitlab, GITLAB_API_BASE_URL: "https://gitlab.example.com/api/v4" }));
    const jira = { JIRA_BASE_URL: "https://Acme.atlassian.net/", JIRA_EMAIL: "a@example.com", JIRA_API_TOKEN: "not-real" };
    expect(key(jira)).toBe(key({ ...jira, JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_PROJECT_KEY: "WEB" }));
  });
});

describe("plans", () => {
  it("commits the content that was validated, even when the plan is changed meanwhile", async () => {
    const adapter = memory();
    const work = createWorkClient({ adapter });
    const plan = await work.prepareComment("1", { body: "first" });
    const pending = work.commit(plan, { idempotencyKey: "event-1" });
    (plan.input as { body: string }).body = "second";
    expect((await pending).comment.body).toBe("first");
  });

  it("plans the comment that was passed, even when the input is changed meanwhile", async () => {
    const work = createWorkClient({ adapter: memory() });
    const input = { body: "first" };
    const pending = work.prepareComment("1", input);
    input.body = "second";
    expect((await pending).input.body).toBe("first");
  });

  it("applies exactly the preview named by --expect-plan", async () => {
    const preview = await cli(["update", "DEMO-1", "--demo", "--title", "A", "--json"], {});
    expect(preview.data.plan).toMatch(/^[0-9a-f]{16}$/);
    const apply = (title: string) => cli(["update", "DEMO-1", "--demo", "--title", title, "--yes", "--expect-plan", preview.data.plan, "--json"], {});
    expect((await apply("B")).code).toBe(4);
    expect(await apply("A")).toMatchObject({ code: 0, data: { status: "committed" } });
    const create = await cli(["create", "--demo", "--title", "A", "--json"], {});
    expect((await cli(["create", "--demo", "--title", "B", "--yes", "--expect-plan", create.data.plan, "--json"], {})).code).toBe(4);
  });
});

describe("providers", () => {
  it.each([
    ["a comment", "/close"], ["an indented line", "Done.\n  /assign @someone"], ["a bare command", "Text\n/shrug"],
  ])("refuses GitLab quick actions in %s before anything is posted", async (_name, body) => {
    const fetch = vi.fn<WorkFetch>(async () => reply({}));
    const adapter = gitlabWorkAdapter({ project: "acme/web", token: "not-real", fetch });
    await expect(adapter.addComment("1", { body })).rejects.toThrow(/quick action/i);
    await expect(adapter.create({ title: "New", description: body })).rejects.toThrow(/quick action/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not take a GitLab path for a quick action", async () => {
    const fetch = vi.fn<WorkFetch>(async (_url, init) => reply({ id: 5, body: JSON.parse(String(init?.body)).body as string, created_at: "2026-01-01T00:00:00Z" }));
    const adapter = gitlabWorkAdapter({ project: "acme/web", token: "not-real", fetch });
    for (const body of ["/usr/bin/node fails", "See /close", "a/b", "/api/v4/projects"]) await expect(adapter.addComment("1", { body })).resolves.toMatchObject({ body });
  });

  it("checks the state before it creates a GitHub issue", async () => {
    const fetch = vi.fn<WorkFetch>(async () => reply(issue));
    await expect(githubWorkAdapter({ owner: "acme", repo: "web", fetch }).create({ title: "X", state: "typo" })).rejects.toBeInstanceOf(WorkValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([[{ message: "no comment" }], [[]], ["<html>"], [null]])("does not turn the unexpected answer %j into a receipt", async (answer) => {
    const adapter = githubWorkAdapter({ owner: "acme", repo: "web", fetch: async () => reply(answer) });
    await expect(adapter.addComment("1", { body: "Hi" })).rejects.toBeInstanceOf(WorkError);
    await expect(adapter.get("1")).rejects.toBeInstanceOf(WorkError);
    if (!Array.isArray(answer)) await expect(adapter.list()).rejects.toBeInstanceOf(WorkError);
  });
});

describe("redaction", () => {
  it.each(['to"ken\\with-quotes', "abc"])("removes the credential %j from JSON output", async (token) => {
    const env = { GITHUB_TOKEN: token, GITHUB_REPOSITORY: "acme/web" };
    const { text, data } = await cli(["get", "1", "--json"], env, async () => reply({ ...issue, body: `Token: ${token}!` }));
    expect(data.description).toBe("Token: [redacted]!");
    expect(text).not.toContain(JSON.stringify(token).slice(1, -1));
  });

  it("does not send a credential either, because the approval could not show it", async () => {
    const env = { GITHUB_TOKEN: "not-a-real-token" };
    const { code, data } = await cli(["comment", "DEMO-1", "--demo", "--body", "Use not-a-real-token", "--yes", "--json"], env);
    expect(code).toBe(1);
    expect(data.error).toMatchObject({ code: "validation", message: expect.stringContaining("credential") });
  });

  it("removes a credential from JSON inside a string", () => {
    const token = 'to"ken-1234';
    const redact = redactor({ GITHUB_TOKEN: token });
    expect(JSON.stringify(redact.value({ details: JSON.stringify({ token }) }))).not.toContain("ken-1234");
  });
});

describe("webhooks", () => {
  it.each([
    ["linear", { action: "update", type: "Issue", data: { id: "1", identifier: "A-1", state: {} } }],
    ["jira", { webhookEvent: "jira:issue_updated", issue: { key: "A-1", fields: { priority: {} } } }],
    ["jira", { webhookEvent: "jira:issue_updated", issue: { key: "A-1", fields: { issuetype: {} } } }],
    ["github", { action: "opened", issue: { number: 1, type: { name: 5 } } }],
  ] as const)("reports a malformed %s payload as a validation error", (provider, payload) => {
    expect(() => parseUnverifiedWebhook(provider, { headers: {}, body: JSON.stringify(payload) })).toThrow(WorkValidationError);
  });
});
