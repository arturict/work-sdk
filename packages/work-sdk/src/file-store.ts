import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { WorkValidationError } from "./errors.js";
import { assertNonEmpty, changeId, fingerprint } from "./internal.js";
import type { CommitReference, CommitResult, IdempotencyAcquireResult, IdempotencyStore } from "./types.js";

/** Everything lives in a directory of its own, because the chosen one may hold other files. The number is that of the format. */
const ROOT = "idempotency-v1";
/** Shows that the store made that directory itself. Without it, nothing in there is ever deleted. */
const MARKER = "work-sdk-idempotency";
const RECORD = /^[0-9a-f]{64}\.\d+\.(claim|unknown|settled|cleared)(\.[0-9a-f-]{36}\.tmp)?$/;
/** Records live in directories that cover this much time each. Only whole directories are deleted. */
const PERIOD_MS = 30 * 24 * 60 * 60 * 1_000;
/** A claim older than this belongs to a process that hangs or died where nobody can see it. */
const LEASE_MS = 15 * 60 * 1_000;

export interface FileIdempotencyStoreOptions {
  /**
   * Names the tracker and container the keys belong to, for example `github:acme/web`. The same key in another
   * scope is a different key.
   */
  scope: string;
  /** Must be on a local disk. The store works in a subdirectory of its own. Defaults to {@link defaultStateDirectory}. */
  directory?: string;
  /** How long a key is remembered, from one minute to 30 days. Defaults to 30 days. */
  expiresAfterMs?: number;
}

interface Claim {
  lease: string;
  intent: string;
  claimedAt: number;
  pid: number;
  host: string;
}

type Settled = { state: "completed"; reference: CommitReference } | { state: "released" };

interface Position {
  period: number;
  round: number;
}

type Found = Position & { claim: Claim | undefined; state: "in-flight" | "ambiguous" | Settled; isDamaged?: boolean };

/** `WORK_SDK_STATE_DIR`, or the place where the operating system keeps the state of applications. */
export function defaultStateDirectory(env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): string {
  const read = (name: string): string | undefined => env[name]?.trim() || undefined;
  const chosen = read("WORK_SDK_STATE_DIR");
  if (chosen) return chosen;
  if (platform === "win32") return join(read("LOCALAPPDATA") ?? join(homedir(), "AppData", "Local"), "work-sdk");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "work-sdk");
  // The XDG specification tells programs to ignore a relative path.
  const state = read("XDG_STATE_HOME");
  return join(state && isAbsolute(state) ? state : join(homedir(), ".local", "state"), "work-sdk");
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function readJson<T>(path: string): T | "missing" | "unreadable" {
  let text: string;
  try {
    // A link without a target would look like a missing file here, but like an existing one to whoever creates it.
    if (!lstatSync(path).isFile()) return "unreadable";
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return "missing";
    throw error;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return "unreadable";
  }
}

function ownerIsGone(claim: Claim): boolean {
  if (claim.host !== hostname()) return false;
  try {
    process.kill(claim.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Remembers idempotency keys in files, so that several processes on one machine share them and a restart does not
 * lose them.
 *
 * No file is ever changed. A claim is one file, and what became of it is a second one. Both are created in a way
 * that fails if the file exists, so of two processes exactly one gets a claim or settles it. A released or expired
 * claim is followed by another round with a new name instead of being deleted, which leaves no moment where a slow
 * process could remove the claim of another one.
 *
 * The files contain hashes of the key and of the content, the id of the item, and the id, time, and link of a
 * comment. They contain no titles, texts, or credentials.
 *
 * Expiry and the detection of dead processes use the clock of the machine. If it jumps forward by weeks, keys are
 * forgotten early. An operation that runs longer than `expiresAfterMs` loses its claim, and another one can start.
 */
export class FileIdempotencyStore implements IdempotencyStore {
  readonly #scope: string;
  readonly #directory: string;
  readonly #root: string;
  readonly #expiresAfterMs: number;
  #purged = false;

  constructor(options: FileIdempotencyStoreOptions) {
    assertNonEmpty(options.scope, "scope");
    const { expiresAfterMs = PERIOD_MS } = options;
    if (!(expiresAfterMs >= 60_000 && expiresAfterMs <= PERIOD_MS)) {
      throw new WorkValidationError("expiresAfterMs must be between one minute and 30 days", { details: { field: "expiresAfterMs" } });
    }
    this.#scope = options.scope;
    this.#directory = options.directory ?? defaultStateDirectory();
    this.#root = join(this.#directory, ROOT);
    this.#expiresAfterMs = expiresAfterMs;
  }

  acquire(key: string, intentFingerprint: string): IdempotencyAcquireResult {
    try {
      return this.#acquire(this.#name(key), intentFingerprint);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      throw new Error(`Cannot use the idempotency directory ${this.#directory} (${code}). Nothing was sent. Choose another one with the directory option or WORK_SDK_STATE_DIR.`, { cause: error });
    }
  }

  complete(key: string, leaseId: string, result: CommitResult): void {
    const position = this.#owned(this.#name(key), leaseId);
    if (!position || !this.#settle(this.#name(key), position, { state: "completed", reference: referenceTo(result) })) {
      throw new Error("Idempotency lease is no longer active");
    }
  }

  abandon(key: string, leaseId: string, outcome: "retryable" | "ambiguous"): void {
    const name = this.#name(key);
    const position = this.#owned(name, leaseId);
    if (!position) return;
    if (outcome === "retryable") this.#settle(name, position, { state: "released" });
    else this.#create(this.#path(name, position, "unknown"), {});
  }

  /** Also releases a damaged record, for which nobody can say any more which content it belongs to. */
  resolve(key: string, intentFingerprint: string, result?: CommitResult): boolean {
    const name = this.#name(key);
    const { found } = this.#search(name, this.#period());
    if (found?.state === "ambiguous" && found.isDamaged && !result) return this.#create(this.#path(name, found, "cleared"), {});
    if (found?.state !== "ambiguous" || found.claim?.intent !== intentFingerprint) return false;
    return this.#settle(name, found, result ? { state: "completed", reference: referenceTo(result) } : { state: "released" });
  }

  #acquire(name: string, intent: string): IdempotencyAcquireResult {
    const period = this.#period();
    this.#prepareRoot();
    this.#purge(period);
    for (;;) {
      const { found, round } = this.#search(name, period);
      if (found) return describe(found, intent);
      const position = { period, round };
      const lease = `${position.period}.${position.round}.${changeId()}`;
      const claim: Claim = { lease, intent, claimedAt: Date.now(), pid: process.pid, host: hostname() };
      mkdirSync(join(this.#root, String(period)), { recursive: true, mode: 0o700 });
      // Another process was faster. Look again at what it left.
      if (!this.#create(this.#path(name, position, "claim"), claim)) continue;
      // Around the change of a period, another process may have claimed the key in the neighboring directory after it
      // was searched here. Each one looks again after its own claim, so at least one of them notices.
      if (this.#walk(name, period - 1).found ?? this.#walk(name, period + 1).found) {
        this.#settle(name, position, { state: "released" });
        return { status: "in-flight" };
      }
      return { status: "acquired", leaseId: lease };
    }
  }

  #period(): number {
    return Math.floor(Date.now() / PERIOD_MS);
  }

  #name(key: string): string {
    return fingerprint([this.#scope, key]);
  }

  #path(name: string, { period, round }: Position, kind: "claim" | "unknown" | "settled" | "cleared"): string {
    return join(this.#root, String(period), `${name}.${round}.${kind}`);
  }

  /**
   * Returns the record that decides about a key in one period, or the first unused round. Both come from the same
   * pass: a round that another process claims meanwhile must not be skipped.
   */
  #walk(name: string, period: number): { found?: Found; round: number } {
    for (let round = 0; ; round++) {
      const found = this.#read(name, { period, round });
      if (!found) return { round };
      if (!this.#isOver(found)) return { found, round };
    }
  }

  #search(name: string, period: number): { found?: Found; round: number } {
    const previous = this.#walk(name, period - 1);
    return previous.found ? previous : this.#walk(name, period);
  }

  #isOver({ state, claim }: Found): boolean {
    if (typeof state === "object" && state.state === "released") return true;
    return claim !== undefined && Date.now() - claim.claimedAt > this.#expiresAfterMs;
  }

  #read(name: string, position: Position): Found | undefined {
    const path = this.#path(name, position, "claim");
    const claim = readJson<Claim>(path);
    if (claim === "missing") return undefined;
    const settled = readJson<Settled>(this.#path(name, position, "settled"));
    // Half a file exists on file systems without hard links, while or because a process stopped writing it, and after a
    // damage from outside.
    if (claim === "unreadable" || settled === "unreadable") {
      const readable = claim === "unreadable" ? undefined : claim;
      if (existsSync(this.#path(name, position, "cleared"))) return { ...position, claim: readable, state: { state: "released" } };
      const isFresh = Date.now() - lstatSync(path).mtimeMs < LEASE_MS;
      return { ...position, claim: readable, state: isFresh ? "in-flight" : "ambiguous", isDamaged: true };
    }
    if (settled !== "missing") return { ...position, claim, state: settled };
    // Nobody knows what a process did before it died. Only its own client could have told.
    const isUnknown = readJson(this.#path(name, position, "unknown")) !== "missing" || Date.now() - claim.claimedAt > LEASE_MS || ownerIsGone(claim);
    if (!isUnknown) return { ...position, claim, state: "in-flight" };
    // The owner may have settled the claim and ended after the first look.
    const late = readJson<Settled>(this.#path(name, position, "settled"));
    return { ...position, claim, state: typeof late === "object" ? late : "ambiguous" };
  }

  #owned(name: string, leaseId: string): Position | undefined {
    const [period, round] = leaseId.split(".").map(Number);
    if (!Number.isInteger(period) || !Number.isInteger(round)) return undefined;
    const position = { period: period!, round: round! };
    const claim = readJson<Claim>(this.#path(name, position, "claim"));
    return typeof claim === "object" && claim.lease === leaseId ? position : undefined;
  }

  #settle(name: string, position: Position, settled: Settled): boolean {
    return this.#create(this.#path(name, position, "settled"), settled);
  }

  /** Creates a complete file, or returns false if it exists. */
  #create(path: string, value: object): boolean {
    const text = JSON.stringify(value);
    const temporary = `${path}.${changeId()}.tmp`;
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeSync(file, text);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      return this.#createWithoutLink(path, text);
    } finally {
      rmSync(temporary, { force: true });
    }
    syncDirectory(join(path, ".."));
    return true;
  }

  /** Some file systems have no hard links. There, a crash while writing can leave half a file, which counts as unknown. */
  #createWithoutLink(path: string, text: string): boolean {
    try {
      writeFileSync(path, text, { flag: "wx", mode: 0o600, flush: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  #prepareRoot(): void {
    // Returns nothing if the directory exists, so a foreign one never gets the marker.
    if (mkdirSync(this.#root, { recursive: true, mode: 0o700 }) === undefined) return;
    writeFileSync(join(this.#root, MARKER), "Work SDK keeps idempotency keys here and deletes its own old records.\n", { mode: 0o600 });
  }

  /** Deletes the records of periods that nobody searches or writes to any more, and nothing else. */
  #purge(period: number): void {
    if (this.#purged) return;
    this.#purged = true;
    const old: string[] = [];
    try {
      if (!lstatSync(join(this.#root, MARKER)).isFile()) return;
      for (const entry of readdirSync(this.#root, { withFileTypes: true })) {
        if (entry.isDirectory() && /^\d+$/.test(entry.name) && Number(entry.name) < period - 1) old.push(join(this.#root, entry.name));
      }
    } catch { /* No marker: this directory is not ours. */ }
    for (const directory of old) {
      try {
        for (const name of readdirSync(directory)) {
          if (RECORD.test(name)) rmSync(join(directory, name), { force: true });
        }
        rmdirSync(directory);
      } catch { /* A foreign file is in there, or another process is cleaning up as well. */ }
    }
  }
}

/** Makes the new name itself survive a power failure. Windows cannot open a directory and does not need it. */
function syncDirectory(path: string): void {
  let directory: number | undefined;
  try {
    directory = openSync(path, "r");
    fsyncSync(directory);
  } catch { /* Best effort: the content is already on the disk. */ } finally {
    if (directory !== undefined) closeSync(directory);
  }
}

function describe({ claim, state }: Found, intent: string): IdempotencyAcquireResult {
  if (claim && claim.intent !== intent) return { status: "conflict" };
  if (typeof state === "string") return { status: state };
  // A released record never gets here, because it no longer decides about the key.
  return state.state === "completed" ? { status: "recorded", reference: state.reference } : { status: "in-flight" };
}

function referenceTo({ action, item, comment, committedAt }: CommitResult): CommitReference {
  return {
    action,
    itemId: item.id,
    committedAt,
    ...(comment ? { comment: { id: comment.id, createdAt: comment.createdAt, ...(comment.url ? { url: comment.url } : {}) } } : {}),
  };
}
