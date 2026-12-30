import { describe, expect, it } from "vitest";
import { createWorkClient, type WorkComment, type WorkError } from "../src/index.js";
import { memoryWorkAdapter, workCommentFixture, workItemFixture } from "../src/testing.js";
import { signed } from "./signed.js";

/** The post fails without creating anything unless `found` says otherwise. The own account wrote every comment here. */
async function lost(options: {
  body?: string;
  updatedAt?: string;
  /** The local clock. Comment times come from the provider. */
  preparedAt?: string;
  checkDuplicates?: boolean;
  before?: Array<Partial<WorkComment>>;
  found?: Array<Partial<WorkComment>>;
}) {
  const { body = "build", updatedAt = "2026-01-01T00:00:00Z", preparedAt = "2026-12-30T12:00:00.400Z", checkDuplicates = true, before = [], found = before } = options;
  const fixtures = (comments: Array<Partial<WorkComment>>) => comments.map((comment) => workCommentFixture({ id: "c", body: "build", ...comment }));
  let comments = fixtures(before);
  let posts = 0;
  const base = memoryWorkAdapter({ items: [workItemFixture({ id: "1", updatedAt })] });
  const work = createWorkClient({
    now: () => new Date(preparedAt),
    adapter: signed({ ...base, addComment: async () => { posts++; throw new Error("socket closed"); }, listComments: async () => ({ items: comments }) }),
  });
  const plan = await work.prepareComment("1", { body }, { checkDuplicates });
  const key = { idempotencyKey: "k", acceptWarnings: true };
  await work.commit(plan, key).catch(() => undefined);
  comments = fixtures(found);
  const { status } = await work.reconcileComment(plan, { idempotencyKey: "k" });
  const next = await work.commit(plan, key).then((receipt) => receipt.comment.id, (error: WorkError) => error.code);
  expect(posts).toBe(1);
  return { status, next };
}

const applied = { status: "applied", next: "c" };
const unknown = { status: "unknown", next: "ambiguous" };

describe("a comment settles an unknown key", () => {
  it("when the provider created it after the plan", async () => {
    expect(await lost({ found: [{ createdAt: "2026-12-30T12:00:01Z" }] })).toEqual(applied);
  });

  it("when the provider cuts its times to whole seconds", async () => {
    expect(await lost({ found: [{ createdAt: "2026-12-30T12:00:00Z" }] })).toEqual(applied);
  });
});

describe("a comment is only a candidate", () => {
  it.each([[true], [false]])("when it is older than the plan, although newer than the item (checkDuplicates: %s)", async (checkDuplicates) => {
    expect(await lost({ checkDuplicates, before: [{ createdAt: "2026-01-02T00:00:00Z" }] })).toEqual(unknown);
  });

  it("when the plan could not have known it, for example because it was edited or moved into the last 100", async () => {
    expect(await lost({ found: [{ createdAt: "2026-01-02T00:00:00Z" }] })).toEqual(unknown);
  });

  it("when the plan does not say which comments were there", async () => {
    expect(await lost({ checkDuplicates: false, found: [{ createdAt: "2026-12-30T12:00:01Z" }] })).toEqual(unknown);
  });

  it("when the local clock is ahead", async () => {
    expect(await lost({ preparedAt: "2026-12-30T12:05:00Z", found: [{ createdAt: "2026-12-30T12:00:01Z" }] })).toEqual(unknown);
  });

  it.each(["2026-12-30T11:59:59Z", "2026-12-30T12:00:00Z"])("when the local clock is behind and the item changed later or in the same second: %s", async (createdAt) => {
    expect(await lost({ preparedAt: "2026-12-30T11:00:00Z", updatedAt: "2026-12-30T12:00:00Z", found: [{ createdAt }] })).toEqual(unknown);
  });

  it("when the local clock is behind and the plan lists it", async () => {
    expect(await lost({ preparedAt: "2025-01-01T00:00:00Z", before: [{ createdAt: "2026-01-02T00:00:00Z" }] })).toEqual(unknown);
  });

  it.each([
    ["the plan is an indented code block", "    build", "build"],
    ["the comment is an indented code block", "build", "    build"],
    ["a line inside is indented differently", "- a\n  - b", "- a\n- b"],
    ["it has two spaces for a line break", "a\nb", "a  \nb"],
  ])("when %s", async (_name, body, posted) => {
    expect((await lost({ body, found: [{ body: posted, createdAt: "2026-12-30T12:00:01Z" }] })).next).toBe("ambiguous");
  });
});

it("line endings and newlines at the end make no difference", async () => {
  expect(await lost({ body: "    a\n    b", found: [{ body: "    a\r\n    b\r\n", createdAt: "2026-12-30T12:00:01Z" }] })).toEqual(applied);
});
