import { createHash } from "node:crypto";
import { WorkValidationError } from "./errors.js";
import type { UpdateWorkItemInput, WorkProvider } from "./types.js";

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(",")}}`;
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function changeId(): string {
  return globalThis.crypto.randomUUID();
}

/** Drops keys whose value is `undefined`, so an absent field and an explicitly undefined field behave identically. */
export function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

/** Compares two name lists as case-insensitive sets, for providers whose names ignore case. */
export function sameNames(left: readonly string[], right: readonly string[]): boolean {
  const normalize = (names: readonly string[]): string[] => [...new Set(names.map((name) => name.trim().toLowerCase()))].sort();
  return stableStringify(normalize(left)) === stableStringify(normalize(right));
}

type LabelInput = Pick<UpdateWorkItemInput, "labels" | "addLabels" | "removeLabels">;

function sameLabel(left: string, right: string, ignoreCase: boolean): boolean {
  return left === right || (ignoreCase && left.toLowerCase() === right.toLowerCase());
}

/** Rejects label changes that contradict each other, before anything is read. */
export function assertLabelChanges(input: LabelInput, ignoreCase: boolean, provider: WorkProvider): void {
  const { labels, addLabels, removeLabels } = input;
  if (addLabels === undefined && removeLabels === undefined) return;
  if (labels !== undefined) throw new WorkValidationError("Use either labels or addLabels and removeLabels, not both", { provider, details: { field: "labels" } });
  for (const [field, names] of [["addLabels", addLabels], ["removeLabels", removeLabels]] as const) {
    for (const name of names ?? []) assertNonEmpty(name, field);
  }
  const both = addLabels?.filter((name) => removeLabels?.some((other) => sameLabel(name, other, ignoreCase)));
  if (both?.length) throw new WorkValidationError(`Cannot add and remove the same label: ${both.join(", ")}`, { provider, details: { field: "labels", labels: both } });
}

/** What really has to change on an item, with removed labels in the spelling the item uses, and the resulting set. */
export function labelChanges(current: readonly string[], input: LabelInput, ignoreCase: boolean): { add: string[]; remove: string[]; after: string[] } {
  const add: string[] = [];
  for (const name of input.addLabels ?? []) {
    if (![...current, ...add].some((existing) => sameLabel(existing, name, ignoreCase))) add.push(name);
  }
  const remove = current.filter((existing) => input.removeLabels?.some((name) => sameLabel(existing, name, ignoreCase)));
  return { add, remove, after: [...current.filter((name) => !remove.includes(name)), ...add] };
}

/** Turns added and removed labels into the complete set, for providers that can only replace it. */
export function withAllLabels<T extends LabelInput>(input: T, current: readonly string[], ignoreCase: boolean): Omit<T, "addLabels" | "removeLabels"> {
  const { addLabels, removeLabels, ...rest } = input;
  return addLabels === undefined && removeLabels === undefined ? rest : { ...rest, labels: labelChanges(current, input, ignoreCase).after };
}

export function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) {
    throw new WorkValidationError(`${field} must not be empty`, { details: { field } });
  }
}

export function assertLimit(limit: number | undefined): void {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
    throw new WorkValidationError("limit must be an integer between 1 and 100", { details: { field: "limit" } });
  }
}

/** Applies the default page size of an adapter and rejects sizes outside the portable range. */
export function pageLimit(limit: number | undefined, fallback: number, provider: WorkProvider): number {
  const size = limit ?? fallback;
  if (!Number.isInteger(size) || size < 1 || size > 100) throw new WorkValidationError("limit must be between 1 and 100", { provider });
  return size;
}

/** Reads the number after a cursor prefix, so that a cursor of another list or provider is rejected. */
export function cursorNumber(cursor: string, prefix: string, provider: WorkProvider): number {
  const value = cursor.startsWith(prefix) ? cursor.slice(prefix.length) : "";
  if (!/^\d{1,9}$/.test(value)) throw new WorkValidationError("Invalid comment cursor", { provider, details: { cursor } });
  return Number(value);
}

/**
 * Trackers rewrite harmless details of a comment: line endings, trailing spaces, the bullet character, and
 * backslash escapes. Everything else counts as a different text.
 */
function commentText(body: string): string {
  return body
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+$/gm, "")
    .replace(/^([^\S\n]*)[*+](?=[^\S\n])/gm, "$1-")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .trim();
}

export function sameComment(left: string, right: string): boolean {
  return commentText(left) === commentText(right);
}

/** Validates a required adapter option and returns its trimmed string form. */
export function requiredOption(value: string | number, field: string, provider: WorkProvider): string {
  const normalized = String(value).trim();
  if (!normalized) throw new WorkValidationError(`${field} must not be empty`, { provider, details: { field } });
  return normalized;
}
