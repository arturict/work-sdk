import type { CommitResult, PreparedWorkChange, WorkItem } from "../types.js";

// Titles and comments are written by other people. Without this, terminal escape sequences or
// bidirectional overrides inside them could repaint the very diff that is being approved.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export function safeText(value: string): string {
  return value.replaceAll("\r\n", "\n").replace(INVISIBLE, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

/** Drops the provider payloads kept under `raw`; they are large and repeat the normalized fields. */
export function withoutRaw<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (key, entry: unknown) => (key === "raw" ? undefined : entry))) as T;
}

function lines(value: unknown): string[] {
  if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) return ["(empty)"];
  if (Array.isArray(value)) return [safeText(value.map(String).join(", ")).replaceAll("\n", " ")];
  return safeText(String(value)).split("\n");
}

/** The field-level diff a person or an agent approves. */
export function renderChange(change: PreparedWorkChange): string {
  const output = [safeText(change.summary)];
  for (const { field, before, after } of change.changes) {
    output.push(`  ${field}`);
    if (change.action === "update") output.push(...lines(before).map((line) => `    - ${line}`));
    output.push(...lines(after).map((line) => `    + ${line}`));
  }
  for (const warning of change.warnings) output.push(`  warning: ${safeText(warning.message)}`);
  return output.join("\n");
}

export function renderList(items: readonly WorkItem[]): string {
  if (!items.length) return "No matching items.";
  const cells = items.map((item) => [safeText(item.identifier), safeText(item.stateName), safeText(item.title).replaceAll("\n", " ")] as const);
  const width = (column: 0 | 1): number => Math.max(...cells.map((row) => row[column].length));
  return cells.map((row) => `${row[0].padEnd(width(0))}  ${row[1].padEnd(width(1))}  ${row[2]}`).join("\n");
}

export function renderItem(item: WorkItem): string {
  const facts: Array<[string, string | undefined]> = [
    ["state", item.stateName === item.state ? item.state : `${item.stateName} (${item.state})`],
    ["kind", item.kind],
    ["priority", item.priority === "none" ? undefined : item.priority],
    ["assignees", item.assignees.map((user) => (user.displayName === user.id ? user.id : `${user.displayName} (${user.id})`)).join(", ")],
    ["labels", item.labels.map((label) => label.name).join(", ")],
    ["parent", item.parentId],
    ["updated", item.updatedAt],
    ["revision", item.revision],
    ["url", item.url],
  ];
  const body = facts.filter(([, value]) => value).map(([name, value]) => `  ${name.padEnd(9)} ${safeText(value!)}`);
  return [
    `${safeText(item.identifier)}  ${safeText(item.title)}`,
    ...body,
    ...(item.description ? ["", safeText(item.description)] : []),
  ].join("\n");
}

export function renderReceipt(result: CommitResult): string {
  const verb = { create: "Created", update: "Updated", comment: "Commented on" }[result.action];
  const url = result.comment?.url ?? result.item.url;
  return [
    `${verb} ${safeText(result.item.identifier)}${result.replayed ? " (already done earlier with this idempotency key, nothing was sent again)" : ""}`,
    ...(url ? [safeText(url)] : []),
  ].join("\n");
}
