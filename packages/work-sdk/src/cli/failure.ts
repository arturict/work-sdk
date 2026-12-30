import { WorkError } from "../errors.js";
import type { WorkComment } from "../types.js";
import { ConfigError } from "./connection.js";
import { safeText, withoutRaw } from "./render.js";

export const EXIT = { done: 0, failed: 1, usage: 2, unconfirmed: 3, conflict: 4, ambiguous: 5 } as const;

/** The result of one command, in both output formats. */
export interface Outcome {
  code: number;
  json: unknown;
  text: string;
}

export class UsageError extends Error {
  override readonly name = "UsageError";
}

export function failure(error: unknown, options: { hasKey?: boolean } = {}): Outcome {
  if (error instanceof UsageError || error instanceof ConfigError) {
    const code = error instanceof UsageError ? "usage" : "configuration";
    return { code: EXIT.usage, json: { error: { code, message: error.message } }, text: `${error.message}${code === "usage" ? "\nSee work-sdk --help" : ""}` };
  }
  if (!(error instanceof WorkError)) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: EXIT.failed, json: { error: { code: "unexpected", message } }, text: message };
  }
  const cause = error.cause instanceof WorkError ? error.cause : undefined;
  const details = (typeof error.details === "object" ? error.details : undefined) as { candidates?: WorkComment[]; action?: string; idempotencyKey?: string } | null | undefined;
  const candidates = error.code === "ambiguous" ? details?.candidates : undefined;
  const retry = (condition: string, purpose: string) => options.hasKey ? ` ${condition}, add --retry-unknown to ${purpose}.` : "";
  const advice = {
    conflict: details?.idempotencyKey === undefined
      ? "Nothing was written. Read the item again, then preview the change again."
      : "Nothing was written. This idempotency key already belongs to a write with other content. Use another key for this one.",
    in_flight: "Another process is sending the same write right now. Wait for it, then try again.",
    ambiguous: candidates?.length
      ? `A comment with the same text is already on the item. If it is the one you sent, nothing is left to do.${retry("If it is not", "send yours")}`
      : details?.action === "create"
        ? `The item may exist already. Look at the newest items before trying again. A new one can take several seconds to appear in lists.${retry("If it is not there", "create it")}`
        : `The write may have reached the provider. Look at the item before trying again.${retry("If nothing is there", "send it again")}`,
  }[error.code as string] ?? (error.notApplied ? "Nothing was written." : undefined);
  const code = error.code === "conflict" || error.code === "in_flight" ? EXIT.conflict : error.code === "ambiguous" ? EXIT.ambiguous : EXIT.failed;
  return {
    code,
    json: {
      error: {
        code: error.code,
        message: error.message,
        ...(error.provider === undefined ? {} : { provider: error.provider }),
        ...(error.status === undefined ? {} : { status: error.status }),
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        ...(cause ? { cause: { code: cause.code, message: cause.message, ...(cause.status === undefined ? {} : { status: cause.status }) } } : {}),
        ...(candidates ? { candidates: withoutRaw(candidates) } : {}),
        ...(advice ? { advice } : {}),
      },
    },
    text: [
      `${error.message} (${error.code})`,
      ...(cause ? [`Cause: ${cause.message} (${cause.code})`] : []),
      ...(candidates ? ["Comments with the same text:", ...candidates.map((comment) => `  ${comment.createdAt}  ${comment.author?.displayName ?? "Unknown author"}  ${comment.url ?? comment.id}`)] : []),
      ...(advice ? [advice] : []),
    ].map(safeText).join("\n"),
  };
}
