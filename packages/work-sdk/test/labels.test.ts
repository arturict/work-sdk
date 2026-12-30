import { describe, expect, it } from "vitest";
import { azureDevOpsWorkAdapter } from "../src/azure-devops.js";
import { createWorkClient } from "../src/client.js";
import { WorkConflictError, WorkValidationError } from "../src/errors.js";
import { githubWorkAdapter } from "../src/github.js";
import { gitlabWorkAdapter } from "../src/gitlab.js";
import type { WorkFetch } from "../src/http.js";
import type { WorkAdapter } from "../src/index.js";
import { jiraWorkAdapter } from "../src/jira.js";
import { linearWorkAdapter } from "../src/linear.js";
import { fullWorkCapabilities, memoryWorkAdapter, workItemFixture } from "../src/testing.js";

const reply = (value: unknown, status = 200) => new Response(value === undefined ? null : JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const dates = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const item = (...labels: string[]) => workItemFixture({ id: "1", labels: labels.map((name) => ({ name })) });
const names = (labels: ReadonlyArray<{ name: string }> | undefined) => labels?.map((label) => label.name);

/** Each fake has the labels Bug and Web, knows Next, applies a write, and records its body. */
const providers: Record<string, () => { adapter: WorkAdapter; bodies: unknown[] }> = {
  github: () => {
    const bodies: unknown[] = [];
    let labels = ["Bug", "Web"];
    const fetch: WorkFetch = async (url, init) => {
      const target = decodeURIComponent(String(url).split("/issues/1")[1] ?? "");
      if (init?.method) bodies.push(`${init.method} ${target}${init.body ? ` ${init.body}` : ""}`);
      if (init?.method === "POST") labels = [...labels, ...JSON.parse(String(init.body)).labels];
      if (init?.method === "DELETE") labels = labels.filter((name) => target !== `/labels/${name}`);
      return reply({ number: 1, title: "One", state: "open", labels: labels.map((name) => ({ name })), ...dates });
    };
    return { bodies, adapter: githubWorkAdapter({ owner: "acme", repo: "web", fetch }) };
  },
  gitlab: () => {
    const bodies: unknown[] = [];
    let labels = ["Bug", "Web"];
    const fetch: WorkFetch = async (url, init) => {
      if (String(url).includes("/labels")) return reply(["Bug", "Web", "Next"].map((name, id) => ({ id, name })));
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        const removed = body.remove_labels?.split(",") ?? [];
        labels = [...labels.filter((name) => !removed.includes(name)), ...(body.add_labels?.split(",") ?? [])];
      }
      return reply({ iid: 1, title: "One", state: "opened", labels, ...dates });
    };
    return { bodies, adapter: gitlabWorkAdapter({ project: "acme/web", fetch }) };
  },
  linear: () => {
    const bodies: unknown[] = [];
    const known = ["Bug", "Web", "Next"].map((name) => ({ id: `label-${name}`, name, isGroup: false, team: null }));
    let labels = known.slice(0, 2);
    const fetch: WorkFetch = async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes("WorkSdkLabels")) {
        const wanted = variables.filter.or.map((entry: { name: { eqIgnoreCase: string } }) => entry.name.eqIgnoreCase.toLowerCase());
        return reply({ data: { issueLabels: { nodes: known.filter((label) => wanted.includes(label.name.toLowerCase())) } } });
      }
      if (query.startsWith("mutation")) {
        bodies.push(variables.input);
        const { addedLabelIds = [], removedLabelIds = [] } = variables.input;
        labels = known.filter((label) => (labels.includes(label) || addedLabelIds.includes(label.id)) && !removedLabelIds.includes(label.id));
      }
      const issue = { id: "1", identifier: "ENG-1", title: "One", labels: { nodes: labels }, createdAt: dates.created_at, updatedAt: dates.updated_at };
      return reply({ data: { issue, issueUpdate: { success: true, issue } } });
    };
    return { bodies, adapter: linearWorkAdapter({ apiKey: "not-real", teamId: "team", fetch }) };
  },
  jira: () => {
    const bodies: unknown[] = [];
    let labels = ["Bug", "Web"];
    const fetch: WorkFetch = async (_url, init) => {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        for (const { add, remove } of body.update.labels) labels = [...labels.filter((name) => name !== remove), ...(add ? [add] : [])];
        return reply(undefined, 204);
      }
      return reply({ id: "1", key: "ENG-1", fields: { summary: "One", labels, created: dates.created_at, updated: dates.updated_at } });
    };
    return { bodies, adapter: jiraWorkAdapter({ baseUrl: "https://acme.atlassian.net", projectKey: "ENG", fetch }) };
  },
  "azure-devops": () => {
    const bodies: unknown[] = [];
    let tags = "Bug; Web";
    const fetch: WorkFetch = async (_url, init) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Array<{ path: string; value: unknown }>;
        const patched = body.find((entry) => entry.path === "/fields/System.Tags");
        expect(body).toContainEqual({ op: "test", path: "/rev", value: 1 });
        bodies.push(patched?.value);
        tags = String(patched?.value ?? tags);
      }
      return reply({ id: 1, rev: 1, fields: { "System.TeamProject": "Platform", "System.Title": "One", "System.Tags": tags } });
    };
    return { bodies, adapter: azureDevOpsWorkAdapter({ organization: "acme", project: "Platform", fetch }) };
  },
};

const sent: Record<string, unknown> = {
  github: ["POST /labels {\"labels\":[\"Next\"]}", "DELETE /labels/Bug"],
  gitlab: { add_labels: "Next", remove_labels: "Bug" },
  linear: { addedLabelIds: ["label-Next"], removedLabelIds: ["label-Bug"] },
  jira: { update: { labels: [{ add: "Next" }, { remove: "Bug" }] } },
  "azure-devops": "Web; Next",
};

describe.each(Object.entries(providers))("%s", (provider, connect) => {
  it("adds and removes single labels and keeps the others", async () => {
    const { adapter, bodies } = connect();
    const work = createWorkClient({ adapter });
    const plan = await work.prepareUpdate("1", { addLabels: ["Next", "Web"], removeLabels: ["Bug", "Absent"] });
    expect(plan.changes).toEqual([{ field: "labels", before: ["Bug", "Web"], after: ["Web", "Next"] }]);
    const receipt = await work.commit(plan);
    expect(names(receipt.item?.labels)?.sort()).toEqual(["Next", "Web"]);
    if (provider === "github") expect(bodies).toEqual(sent.github);
    else {
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject(sent[provider] as object);
    }
  });

  it("writes nothing when the labels already fit", async () => {
    const { adapter, bodies } = connect();
    const work = createWorkClient({ adapter });
    const plan = await work.prepareUpdate("1", { addLabels: ["Bug"], removeLabels: ["Absent"] });
    expect(plan.changes).toEqual([]);
    await work.commit(plan);
    expect(bodies).toEqual([]);
  });

  it("follows the provider on upper and lower case", async () => {
    const work = createWorkClient({ adapter: connect().adapter });
    const ignoresCase = provider !== "gitlab" && provider !== "jira";
    expect(work.capabilities.labelChanges).toEqual({ ignoreCase: ignoresCase });
    const plan = await work.prepareUpdate("1", { removeLabels: ["bug"] });
    expect(plan.changes).toEqual(ignoresCase ? [{ field: "labels", before: ["Bug", "Web"], after: ["Web"] }] : []);
  });

  it("refuses contradictions before it reads anything, also without the client", async () => {
    const { adapter, bodies } = connect();
    await expect(adapter.update("1", { labels: ["a"], addLabels: ["b"] })).rejects.toBeInstanceOf(WorkValidationError);
    await expect(adapter.update("1", { addLabels: ["a"], removeLabels: ["a"] })).rejects.toBeInstanceOf(WorkValidationError);
    expect(bodies).toEqual([]);
  });
});

describe("GitHub", () => {
  /** Somebody else changes the labels directly before each write, and single writes can be refused. */
  const busy = (labels: string[], options: { before?: () => void; refuse?: string } = {}) => {
    const writes: string[] = [];
    const fetch: WorkFetch = async (url, init) => {
      const target = decodeURIComponent(String(url).split("/issues/1")[1] ?? "");
      if (init?.method) {
        writes.push(`${init.method} ${target}`);
        options.before?.();
        if (options.refuse === init.method) return reply({ message: "no" }, 403);
        if (init.method === "POST") labels.push(...JSON.parse(String(init.body)).labels);
        if (init.method === "DELETE") {
          const at = labels.indexOf(target.slice("/labels/".length));
          if (at < 0) return reply({ message: "Label does not exist" }, 404);
          labels.splice(at, 1);
        }
      }
      return reply({ number: 1, title: "One", state: "open", labels: labels.map((name) => ({ name })), ...dates });
    };
    return { writes, labels, work: createWorkClient({ adapter: githubWorkAdapter({ owner: "acme", repo: "web", fetch }) }) };
  };

  it.each([{ addLabels: ["Next"] }, { removeLabels: ["needs review/ui"] }])("keeps a label that somebody else sets at the same moment: %j", async (input) => {
    const labels = ["Bug", "needs review/ui"];
    const { work } = busy(labels, { before: () => { if (!labels.includes("human")) labels.push("human"); } });
    await work.commit(await work.prepareUpdate("1", input));
    expect(labels).toEqual(input.addLabels ? ["Bug", "needs review/ui", "human", "Next"] : ["Bug", "human"]);
  });

  it("accepts that somebody else removed the label first", async () => {
    const labels = ["Bug"];
    const { work } = busy(labels, { before: () => { labels.length = 0; } });
    expect((await work.commit(await work.prepareUpdate("1", { removeLabels: ["Bug"] }))).item.labels).toEqual([]);
  });

  it("reports an unknown outcome when only a part was applied", async () => {
    const refused = busy(["Bug"], { refuse: "POST" });
    await expect(refused.work.commit(await refused.work.prepareUpdate("1", { addLabels: ["Next"] }))).rejects.toMatchObject({ code: "authorization", notApplied: true });
    const partly = busy(["Bug"], { refuse: "DELETE" });
    await expect(partly.work.commit(await partly.work.prepareUpdate("1", { addLabels: ["Next"], removeLabels: ["Bug"] }))).rejects.toMatchObject({ code: "ambiguous", cause: { code: "authorization" } });
  });
});

it("refuses an unknown GitLab label that is added, not one that is removed", async () => {
  const { adapter, bodies } = providers.gitlab!();
  await expect(adapter.update("1", { addLabels: ["Typo"] })).rejects.toBeInstanceOf(WorkValidationError);
  expect(bodies).toEqual([]);
  await adapter.update("1", { removeLabels: ["Typo"], title: "One" });
  expect(bodies).toEqual([{ title: "One", remove_labels: "Typo" }]);
});

it("notices when GitLab leaves the labels as they were", async () => {
  const fetch: WorkFetch = async (url) => reply(String(url).includes("/labels") ? [{ id: 1, name: "Next" }] : { iid: 1, title: "One", state: "opened", labels: ["Bug"], ...dates });
  const adapter = gitlabWorkAdapter({ project: "acme/web", fetch });
  await expect(adapter.update("1", { addLabels: ["Next"] })).rejects.toThrow();
  await expect(adapter.update("1", { removeLabels: ["Bug"] })).rejects.toThrow();
});

it("ties calculated Azure DevOps tags to the revision they were calculated from", async () => {
  const { adapter, bodies } = providers["azure-devops"]!();
  await adapter.update("1", { addLabels: ["Next"] });
  expect(bodies).toEqual(["Bug; Web; Next"]);
});

describe("client", () => {
  it("rejects contradictions and empty names", async () => {
    const work = createWorkClient({ adapter: memoryWorkAdapter({ items: [item("a")] }) });
    await expect(work.prepareUpdate("1", { labels: [], removeLabels: ["a"] })).rejects.toThrow("not both");
    await expect(work.prepareUpdate("1", { addLabels: ["a"], removeLabels: ["a"] })).rejects.toThrow("same label");
    await expect(work.prepareUpdate("1", { addLabels: [" "] })).rejects.toBeInstanceOf(WorkValidationError);
  });

  it("warns when the tracker has no labels", async () => {
    const adapter = memoryWorkAdapter({ items: [item()], capabilities: { ...fullWorkCapabilities, labels: false } });
    const plan = await createWorkClient({ adapter }).prepareUpdate("1", { addLabels: ["a"] });
    expect(plan.warnings).toMatchObject([{ code: "unsupported_field", field: "labels" }]);
  });

  it("sends the complete set to an adapter that does not know single labels", async () => {
    const { labelChanges: _native, ...capabilities } = fullWorkCapabilities;
    const adapter = memoryWorkAdapter({ items: [item("a", "b")] });
    const inputs: unknown[] = [];
    const older: WorkAdapter = { ...adapter, capabilities, update: (id, input, options) => { inputs.push(input); return adapter.update(id, input, options); } };
    const work = createWorkClient({ adapter: older });
    await work.commit(await work.prepareUpdate("1", { title: "New", addLabels: ["c"], removeLabels: ["a"] }));
    expect(inputs).toEqual([{ title: "New", labels: ["b", "c"] }]);
  });

  it("does not overwrite labels that changed after the plan", async () => {
    const adapter = memoryWorkAdapter({ items: [item("a")] });
    const work = createWorkClient({ adapter });
    const plan = await work.prepareUpdate("1", { addLabels: ["b"] });
    await adapter.update("1", { addLabels: ["c"] });
    await expect(work.commit(plan)).rejects.toBeInstanceOf(WorkConflictError);
    expect(names((await work.get("1")).labels)).toEqual(["a", "c"]);
  });

  it("recognizes a repeated request with the same key", async () => {
    const adapter = memoryWorkAdapter({ items: [item("a")] });
    const work = createWorkClient({ adapter });
    const run = async () => work.commit(await work.prepareUpdate("1", { addLabels: ["b"] }), { idempotencyKey: "job-1" });
    expect((await run()).replayed).toBe(false);
    expect((await run()).replayed).toBe(true);
  });
});
