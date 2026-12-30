import { describe, expect, it } from "vitest";
import { createWorkClient, MemoryIdempotencyStore, type WorkError } from "../src/index.js";
import { failure } from "../src/cli/failure.js";
import { github } from "../src/github.js";
import { httpError } from "../src/http.js";
import { memoryWorkAdapter, workItemFixture } from "../src/testing.js";

/** Answers as api.github.com gave them in the live test, and the documented shapes of the other providers. */
const refusal = (status: number, details: unknown): WorkError => {
  try {
    return httpError("github", new Response(null, { status }), details, { label: "GitHub" });
  } catch (error) {
    return error as WorkError;
  }
};
const advice = (error: unknown, hasKey = false): string => (failure(error, { hasKey }).json as { error: { advice: string } }).error.advice;

describe("the reason of a refusal", () => {
  it.each([
    ["GitHub field", { message: "Validation Failed", errors: [{ value: "x", resource: "Issue", field: "assignees", code: "invalid" }], status: "422" }, "Validation Failed; assignees invalid"],
    ["GitHub message", { message: "Validation Failed", errors: [{ resource: "IssueComment", code: "unprocessable", field: "data", message: "Body is too long" }] }, "Validation Failed; Body is too long"],
    ["GitLab by field", { message: { title: ["is too long", "is odd"] } }, "title: is too long; title: is odd"],
    ["GitLab text", { error: "state_event does not have a valid value" }, "state_event does not have a valid value"],
    ["Jira", { errorMessages: ["No permission"], errors: { summary: "You must\n specify a summary" } }, "No permission; summary: You must specify a summary"],
    ["Azure DevOps", { $id: "1", message: "TF401320: Rule error", typeKey: "RuleValidationException" }, "TF401320: Rule error"],
  ])("is part of the message: %s", (_name, details, expected) => {
    expect(refusal(422, details)).toMatchObject({ code: "validation", message: `GitHub rejected the request: ${expected}`, details });
  });

  it.each([["an HTML page", "<html>no</html>"], ["nothing", undefined], ["null", null], ["an empty record", {}], ["other shapes", { errors: [3, null], message: "" }]])("is left out for %s", (_name, details) => {
    expect(refusal(400, details).message).toBe("GitHub rejected the request");
  });

  it("is at most one line of 300 characters", () => {
    expect(refusal(400, { message: "x".repeat(5_000) }).message).toHaveLength("GitHub rejected the request: ".length + 300);
  });

  it("reports a deleted issue as not found", async () => {
    const adapter = github({ owner: "acme", repo: "web", token: "t", fetch: async () => Response.json({ message: "This issue was deleted" }, { status: 410 }) });
    await expect(adapter.get("1")).rejects.toMatchObject({ code: "not_found", status: 410, message: "GitHub reports that this no longer exists: This issue was deleted" });
  });
});

describe("the advice after a failure", () => {
  const setup = () => {
    const adapter = memoryWorkAdapter({ items: [workItemFixture({ id: "1" })] });
    return { adapter, work: createWorkClient({ adapter, idempotencyStore: new MemoryIdempotencyStore() }) };
  };

  it("asks for another key when the key belongs to other content", async () => {
    const { work } = setup();
    await work.commit(await work.prepareComment("1", { body: "One" }), { idempotencyKey: "k" });
    const error = await work.commit(await work.prepareComment("1", { body: "Two" }), { idempotencyKey: "k" }).catch((cause: unknown) => cause);
    expect(advice(error)).toContain("Use another key");
    expect(advice(error)).not.toContain("Read the item");
  });

  it("explains a conflict without revision hashes", async () => {
    const { adapter, work } = setup();
    const plan = await work.prepareUpdate("1", { title: "Mine" });
    await adapter.update("1", { title: "Theirs" });
    const error = await work.commit(plan).catch((cause: unknown) => cause) as WorkError;
    expect(error).toMatchObject({ code: "conflict", message: "The item changed after this change was prepared", details: { expected: plan.expectedRevision } });
    expect(advice(error)).toContain("Read the item again");
  });

  it("points to the newest items after an unknown create, now and on a later attempt", async () => {
    const { adapter, work } = setup();
    adapter.create = async () => { throw new Error("socket hang up"); };
    const plan = await work.prepareCreate({ title: "New" });
    for (const attempt of [1, 2]) {
      const error = await work.commit(plan, { idempotencyKey: "k" }).catch((cause: unknown) => cause);
      expect(advice(error), `attempt ${attempt}`).toMatch(/newest items.*several seconds/);
      expect(advice(error)).not.toContain("--retry-unknown");
      expect(advice(error, true)).toContain("If it is not there, add --retry-unknown to create it.");
    }
  });
});
