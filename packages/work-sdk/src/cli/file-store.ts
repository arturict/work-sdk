import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { changeId } from "../internal.js";
import type { CommitResult, IdempotencyAcquireResult, IdempotencyStore } from "../types.js";
import { read, type Env } from "./connection.js";
import { withoutRaw } from "./render.js";

type FileRecord = {
  intentFingerprint: string;
  state: "in-flight" | "completed" | "ambiguous";
  leaseId?: string;
  claimedAt: string;
  result?: CommitResult;
};

export function stateDirectory(env: Env): string {
  const base = read(env, "XDG_STATE_HOME") ?? (process.platform === "win32" ? read(env, "LOCALAPPDATA") : undefined);
  return read(env, "WORK_SDK_STATE_DIR") ?? join(base ?? join(homedir(), ".local", "state"), "work-sdk");
}

/**
 * Remembers idempotency keys between CLI runs on one machine. Creating a file with the `wx` flag is
 * atomic, so two processes cannot both claim a key. A process that dies mid-write leaves its claim
 * behind on purpose: nobody knows whether the provider applied that write.
 */
export class FileIdempotencyStore implements IdempotencyStore {
  readonly #directory: string;
  readonly #scope: string;

  constructor(directory: string, scope: string) {
    this.#directory = directory;
    this.#scope = scope;
  }

  /** Keys are scoped, because the same key and item number can exist in two repositories. */
  pathFor(key: string): string {
    return join(this.#directory, `${createHash("sha256").update(JSON.stringify([this.#scope, key])).digest("hex")}.json`);
  }

  acquire(key: string, intentFingerprint: string): IdempotencyAcquireResult {
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    const leaseId = changeId();
    const record: FileRecord = { intentFingerprint, state: "in-flight", leaseId, claimedAt: new Date().toISOString() };
    try {
      writeFileSync(this.pathFor(key), JSON.stringify(record), { flag: "wx", mode: 0o600 });
      return { status: "acquired", leaseId };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const existing = this.#read(key);
    // An unreadable record belongs to a process that is still writing it or died while doing so.
    if (!existing) return { status: "in-flight" };
    if (existing.intentFingerprint !== intentFingerprint) return { status: "conflict" };
    if (existing.state === "completed" && existing.result) return { status: "completed", result: existing.result };
    return { status: existing.state === "ambiguous" ? "ambiguous" : "in-flight" };
  }

  complete(key: string, leaseId: string, result: CommitResult): void {
    this.#replace(key, { ...this.#owned(key, leaseId), state: "completed", result: withoutRaw(result) });
  }

  abandon(key: string, leaseId: string, outcome: "retryable" | "ambiguous"): void {
    const existing = this.#owned(key, leaseId);
    if (outcome === "retryable") rmSync(this.pathFor(key));
    else this.#replace(key, { ...existing, state: "ambiguous" });
  }

  resolve(key: string, intentFingerprint: string, result?: CommitResult): boolean {
    const existing = this.#read(key);
    if (existing?.state !== "ambiguous" || existing.intentFingerprint !== intentFingerprint) return false;
    if (result) this.#replace(key, { ...existing, state: "completed", result: withoutRaw(result) });
    else rmSync(this.pathFor(key));
    return true;
  }

  #read(key: string): FileRecord | undefined {
    try {
      return JSON.parse(readFileSync(this.pathFor(key), "utf8")) as FileRecord;
    } catch {
      return undefined;
    }
  }

  #owned(key: string, leaseId: string): FileRecord {
    const existing = this.#read(key);
    if (existing?.state !== "in-flight" || existing.leaseId !== leaseId) throw new Error("Idempotency lease is no longer active");
    return existing;
  }

  #replace(key: string, record: FileRecord): void {
    const temporary = `${this.pathFor(key)}.${changeId()}.tmp`;
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    renameSync(temporary, this.pathFor(key));
  }
}
