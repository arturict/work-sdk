import type { WorkItemKind, WorkItemPriority, WorkItemState } from "./types.js";

// Pure translations from provider values to normalized ones. Adapters and webhooks share them,
// so an event never disagrees with a later read of the same item.

export function githubKind(value: { type?: { name?: string } | null }): WorkItemKind {
  const name = value.type?.name?.toLowerCase();
  if (name?.includes("bug")) return "bug";
  if (name?.includes("task")) return "task";
  if (name?.includes("story")) return "story";
  if (name?.includes("epic")) return "epic";
  return "issue";
}

export function githubItemState(value: { state: string; state_reason?: string | null }): WorkItemState {
  if (value.state === "open") return "unstarted";
  return value.state_reason === "not_planned" || value.state_reason === "duplicate" ? "canceled" : "completed";
}

export function gitlabKind(value: { issue_type?: string }): WorkItemKind {
  if (value.issue_type === "task") return "task";
  if (value.issue_type === "issue" || value.issue_type === undefined) return "issue";
  return "other";
}

export function gitlabState(value: { state: string }): WorkItemState {
  return value.state === "closed" ? "completed" : "unstarted";
}

export function linearState(value?: { type: string } | null): WorkItemState {
  switch (value?.type.toLowerCase()) {
    case "triage": case "backlog": return "backlog";
    case "unstarted": return "unstarted";
    case "started": return "started";
    case "completed": return "completed";
    case "canceled": case "cancelled": case "duplicate": return "canceled";
    default: return "unknown";
  }
}

export function linearPriority(value?: number): WorkItemPriority {
  return ({ 0: "none", 1: "urgent", 2: "high", 3: "medium", 4: "low" } as Record<number, WorkItemPriority>)[value ?? 0] ?? "unknown";
}

interface JiraClassified {
  fields: {
    issuetype?: { name: string; subtask?: boolean };
    status?: { statusCategory?: { key?: string } };
    resolution?: { name?: string } | null;
  };
}

export function jiraKind(value: JiraClassified): WorkItemKind {
  if (value.fields.issuetype?.subtask) return "subtask";
  const name = value.fields.issuetype?.name.toLowerCase() ?? "";
  if (name.includes("bug")) return "bug";
  if (name.includes("story")) return "story";
  if (name.includes("epic")) return "epic";
  if (name.includes("task")) return "task";
  return "issue";
}

export function jiraState(value: JiraClassified): WorkItemState {
  const category = value.fields.status?.statusCategory?.key?.toLowerCase();
  if (category === "new") return "unstarted";
  if (category === "indeterminate") return "started";
  if (category === "done") {
    const resolution = value.fields.resolution?.name?.toLowerCase() ?? "";
    return /(cancel|won't|wont|duplicate|declined|not done)/.test(resolution) ? "canceled" : "completed";
  }
  return "unknown";
}

export function jiraPriority(value?: { name: string } | null): WorkItemPriority {
  const name = value?.name.toLowerCase() ?? "";
  if (/highest|urgent|blocker|critical/.test(name)) return "urgent";
  if (/high|major/.test(name)) return "high";
  if (/medium|normal/.test(name)) return "medium";
  if (/low|minor|lowest|trivial/.test(name)) return "low";
  return value ? "unknown" : "none";
}

export const AZURE_STATES: Readonly<Record<string, WorkItemState>> = {
  proposed: "backlog",
  backlog: "backlog",
  new: "unstarted",
  approved: "unstarted",
  "to do": "unstarted",
  todo: "unstarted",
  active: "started",
  committed: "started",
  "in progress": "started",
  doing: "started",
  resolved: "started",
  closed: "completed",
  done: "completed",
  completed: "completed",
  removed: "canceled",
  cut: "canceled",
  canceled: "canceled",
  cancelled: "canceled",
};

export const AZURE_KINDS: Readonly<Record<string, WorkItemKind>> = {
  bug: "bug",
  task: "task",
  "user story": "story",
  story: "story",
  "product backlog item": "story",
  epic: "epic",
  feature: "epic",
  issue: "issue",
  impediment: "issue",
  "test case": "other",
};

export const AZURE_PRIORITIES: Readonly<Record<number, WorkItemPriority>> = {
  1: "urgent",
  2: "high",
  3: "medium",
  4: "low",
};

export function azureTags(value: unknown): Array<{ name: string }> {
  if (typeof value !== "string") return [];
  return value.split(";").map((tag) => tag.trim()).filter(Boolean).map((name) => ({ name }));
}
