import { fingerprint } from "../internal.js";
import type { CommitResult, PreparedWorkChange, WorkComment, WorkItem } from "../types.js";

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

/** Identifies what a plan would do. Two plans share a code only if they write the same content to the same state. */
export function planCode(change: PreparedWorkChange, scope: string): string {
  const { action, input, current, expectedRevision } = change;
  return fingerprint({ scope, action, target: current?.id, input, expectedRevision }).slice(0, 16);
}

const EXCERPT = 400;

function excerpt(value: unknown, limit = EXCERPT): string {
  const line = lines(value).join(" ").replace(/\s+/g, " ").trim();
  return line.length <= limit ? line : `${line.slice(0, limit)}… (${line.length} characters)`;
}

/**
 * One line for the approval prompt of an MCP host, which shows only the arguments of the call. It carries the
 * new content, and the code at the end differs for texts that differ only after the excerpt.
 */
export function approvalSummary(change: PreparedWorkChange, scope: string): string {
  const [subject] = change.action === "update" ? change.summary.split(":") : [change.summary];
  const details = change.changes.map(({ field, before, after }) =>
    change.action === "update" ? `${field}: ${excerpt(before, 80)} → ${excerpt(after)}` : `${field}: ${excerpt(after)}`);
  return `${safeText(subject!)} | ${details.join(" | ")} | plan ${planCode(change, scope)}`;
}

/** The input as the provider would receive it must not contain a configured credential. */
export function leaksCredential(change: PreparedWorkChange, redact: (value: unknown) => unknown): boolean {
  return fingerprint(redact(change.input)) !== fingerprint(change.input);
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

export function renderComments(comments: readonly WorkComment[]): string {
  if (!comments.length) return "No comments.";
  return comments.map((comment) => [
    `${safeText(comment.author?.displayName ?? "Unknown author").replaceAll("\n", " ")}  ${safeText(comment.createdAt)}${comment.url ? `  ${safeText(comment.url)}` : ""}`,
    ...lines(comment.body).map((line) => `  ${line}`),
  ].join("\n")).join("\n\n");
}

export function renderReceipt(result: CommitResult, recovered = false): string {
  const verb = { create: "Created", update: "Updated", comment: "Commented on" }[result.action];
  const url = result.comment?.url ?? result.item.url;
  return [
    `${verb} ${safeText(result.item.identifier)}${result.replayed ? " (already done earlier with this idempotency key, nothing was sent again)" : ""}`,
    ...(recovered ? ["The answer of the provider was lost, but this comment is on the item."] : []),
    ...(url ? [safeText(url)] : []),
  ].join("\n");
}
