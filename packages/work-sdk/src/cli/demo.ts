import { memoryWorkAdapter, workItemFixture } from "../testing.js";
import type { WorkAdapter } from "../types.js";

/** Sample data that lives only in this process. Nothing is sent anywhere. */
export function demoAdapter(): WorkAdapter {
  const provider = "demo";
  const project = { id: "DEMO", key: "DEMO", name: "Demo", provider };
  const user = (id: string, displayName: string) => ({ id, displayName, provider });
  return memoryWorkAdapter({
    provider,
    identifierPrefix: "DEMO",
    now: () => new Date(),
    items: [
      workItemFixture({
        id: "1", identifier: "DEMO-1", project, title: "Webhook retries post the same comment twice", kind: "bug",
        description: "When the first request times out, the retry adds a second comment.",
        state: "started", stateName: "In progress", priority: "high",
        assignees: [user("sam", "Sam")], labels: [{ name: "bug" }, { name: "webhooks" }],
      }),
      workItemFixture({
        id: "2", identifier: "DEMO-2", project, title: "Document the staging rollback", kind: "task",
        description: "Write down the steps before the next release.",
        state: "unstarted", stateName: "To do", priority: "medium", labels: [{ name: "docs" }],
      }),
      workItemFixture({
        id: "3", identifier: "DEMO-3", project, title: "Upgrade the build image", kind: "task",
        state: "completed", stateName: "Done", priority: "low",
        assignees: [user("alex", "Alex")], labels: [{ name: "infra" }],
      }),
    ],
  });
}
