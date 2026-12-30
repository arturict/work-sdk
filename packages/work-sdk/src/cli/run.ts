import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { createWorkClient } from "../client.js";
import { WorkConflictError, WorkUnsupportedError, WorkValidationError } from "../errors.js";
import { defaultStateDirectory, FileIdempotencyStore } from "../file-store.js";
import type {
  CommitResult, CreateWorkItemInput, ListCommentsInput, ListWorkItemsInput, PreparedCommentWorkChange, PreparedUpdateWorkChange, PreparedWorkChange, UpdateWorkItemInput,
  WorkItemKind, WorkItemPriority, WorkItemState,
} from "../types.js";
import { type Committed, commitOrReconcile } from "./commit.js";
import { type Connection, ConfigError, connect, isReadOnly, itemId, redactor } from "./connection.js";
import { doctor, renderDoctor } from "./doctor.js";
import { EXIT, failure, type Outcome, UsageError } from "./failure.js";
import { HELP } from "./help.js";
import type { CliIo } from "./io.js";
import { leaksCredential, planCode, renderChange, renderComments, renderItem, renderList, renderReceipt, withoutRaw } from "./render.js";
import { VERSION } from "./version.js";

const STATES: readonly WorkItemState[] = ["backlog", "unstarted", "started", "completed", "canceled", "unknown"];
const STATE_GROUPS: Readonly<Record<string, readonly WorkItemState[]>> = {
  open: ["backlog", "unstarted", "started"],
  closed: ["completed", "canceled"],
};
const PRIORITIES: readonly WorkItemPriority[] = ["urgent", "high", "medium", "low", "none"];
const KINDS: readonly WorkItemKind[] = ["issue", "task", "bug", "story", "epic", "subtask", "other"];

type Options = NonNullable<ParseArgsConfig["options"]>;
const text = { type: "string" } as const;
const many = { type: "string", multiple: true } as const;
const flag = { type: "boolean" } as const;

const GLOBAL: Options = { provider: text, demo: flag, json: flag, timeout: text, help: { ...flag, short: "h" } };
const WRITE: Options = {
  yes: { ...flag, short: "y" }, "dry-run": flag, "accept-warnings": flag, "expect-plan": text, "expect-revision": text, "idempotency-key": text, "retry-unknown": flag,
};
const FIELDS: Options = {
  title: text, description: text, "description-file": text, state: text, priority: text, label: many, assignee: many, parent: text,
};
const COMMANDS: Readonly<Record<string, { options: Options; id: boolean }>> = {
  list: { id: false, options: { state: text, assignee: text, label: many, query: text, project: text, limit: text, cursor: text } },
  get: { id: true, options: {} },
  comments: { id: true, options: { limit: text, cursor: text } },
  create: { id: false, options: { ...FIELDS, ...WRITE, kind: text, project: text } },
  update: {
    id: true,
    options: { ...FIELDS, ...WRITE, "add-label": many, "remove-label": many, "clear-description": flag, "clear-labels": flag, "clear-assignees": flag, "clear-parent": flag },
  },
  comment: { id: true, options: { ...WRITE, body: text, "body-file": text } },
  doctor: { id: false, options: {} },
  mcp: { id: false, options: { "read-only": flag } },
};

/** Typed access to the parsed flags of one command. */
class Flags {
  readonly #values: Readonly<Record<string, unknown>>;
  constructor(values: Readonly<Record<string, unknown>>) {
    this.#values = values;
  }
  text(name: string): string | undefined {
    return this.#values[name] as string | undefined;
  }
  list(name: string): string[] | undefined {
    return this.#values[name] as string[] | undefined;
  }
  on(name: string): boolean {
    return this.#values[name] === true;
  }
  choice<T extends string>(name: string, allowed: readonly T[]): T | undefined {
    const value = this.text(name);
    if (value !== undefined && !allowed.includes(value as T)) throw new UsageError(`--${name} must be one of: ${allowed.join(", ")}`);
    return value as T | undefined;
  }
  integer(name: string, minimum: number, maximum: number): number | undefined {
    const value = this.text(name);
    if (value === undefined) return undefined;
    const number = Number(value);
    if (!Number.isInteger(number) || number < minimum || number > maximum) throw new UsageError(`--${name} must be a whole number from ${minimum} to ${maximum}`);
    return number;
  }
}

/** Keeps only the fields that were given, because an absent field means "leave it alone". */
function given<T extends object>(fields: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
}

async function longText(io: CliIo, flags: Flags, name: "description" | "body"): Promise<string | undefined> {
  const inline = flags.text(name);
  const file = flags.text(`${name}-file`);
  if (inline !== undefined && file !== undefined) throw new UsageError(`Use either --${name} or --${name}-file`);
  if (file === undefined) return inline;
  if (file === "-") return io.readStdin();
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    throw new UsageError(`Cannot read ${file}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`);
  }
}

function listInput(flags: Flags): ListWorkItemsInput {
  const state = flags.text("state")?.split(",").map((name) => name.trim()).flatMap((name) => {
    const states = STATE_GROUPS[name] ?? STATES.filter((candidate) => candidate === name);
    if (!states.length) throw new UsageError(`--state must use: ${[...STATES, ...Object.keys(STATE_GROUPS)].join(", ")}`);
    return states;
  });
  return given<ListWorkItemsInput>({
    state,
    assignee: flags.text("assignee"),
    labels: flags.list("label"),
    query: flags.text("query"),
    project: flags.text("project"),
    limit: flags.integer("limit", 1, 100),
    cursor: flags.text("cursor"),
  });
}

async function createInput(io: CliIo, flags: Flags): Promise<CreateWorkItemInput> {
  const title = flags.text("title");
  if (!title?.trim()) throw new UsageError("create needs --title");
  return given<CreateWorkItemInput>({
    title,
    description: await longText(io, flags, "description"),
    kind: flags.choice("kind", KINDS),
    project: flags.text("project"),
    assigneeIds: flags.list("assignee"),
    labels: flags.list("label"),
    state: flags.text("state"),
    priority: flags.choice("priority", PRIORITIES),
    parentId: flags.text("parent"),
  });
}

async function updateInput(io: CliIo, flags: Flags): Promise<UpdateWorkItemInput> {
  const clearable = <T, E>(name: string, value: T | undefined, clear: string, empty: E): T | E | undefined => {
    if (!flags.on(clear)) return value;
    if (value !== undefined) throw new UsageError(`Use either --${name} or --${clear}`);
    return empty;
  };
  const input = given<UpdateWorkItemInput>({
    title: flags.text("title"),
    description: clearable("description", await longText(io, flags, "description"), "clear-description", null),
    state: flags.text("state"),
    priority: flags.choice("priority", PRIORITIES),
    assigneeIds: clearable("assignee", flags.list("assignee"), "clear-assignees", []),
    labels: clearable("label", flags.list("label"), "clear-labels", []),
    addLabels: flags.list("add-label"),
    removeLabels: flags.list("remove-label"),
    parentId: clearable("parent", flags.text("parent"), "clear-parent", null),
  });
  if (input.labels && (input.addLabels || input.removeLabels)) {
    throw new UsageError("--label and --clear-labels replace every label. Use either them or --add-label and --remove-label");
  }
  if (!Object.keys(input).length) throw new UsageError("update needs at least one field, for example --state completed");
  return input;
}

type WriteStatus = "preview" | "unconfirmed" | "unchanged" | "committed" | "replayed";

async function write(io: CliIo, flags: Flags, connection: Connection, change: PreparedWorkChange, commit: (acceptWarnings: boolean) => Promise<Committed>): Promise<Outcome> {
  const json = flags.on("json");
  const expected = flags.text("expect-revision");
  if (expected !== undefined && change.expectedRevision !== expected) {
    throw new WorkConflictError(
      change.action === "create" ? "--expect-revision does not apply to create" : `The item changed since the preview: expected revision ${expected}, found ${change.expectedRevision}`,
      { provider: change.provider },
    );
  }
  const code = planCode(change, connection.storeScope);
  const expectedPlan = flags.text("expect-plan");
  if (expectedPlan !== undefined && expectedPlan !== code) {
    throw new WorkConflictError("This is not the previewed change: its content differs, or the item changed since the preview", {
      provider: change.provider, details: { expected: expectedPlan, actual: code },
    });
  }
  if (leaksCredential(change, redactor(io.env).value)) {
    throw new WorkValidationError("The new content contains the value of a configured credential. Nothing was sent.", { provider: change.provider });
  }
  const plan = {
    plan: code,
    provider: change.provider,
    action: change.action,
    summary: change.summary,
    ...(change.targetId === undefined ? {} : { targetId: change.targetId }),
    ...(change.expectedRevision === undefined ? {} : { revision: change.expectedRevision }),
    changes: change.changes,
    warnings: change.warnings,
    ...(change.action === "comment" && change.duplicates ? { duplicates: change.duplicates } : {}),
  };
  const outcome = (code: number, status: WriteStatus, message: string, result?: CommitResult, recovered = false): Outcome => ({
    code,
    json: { status, demo: connection.demo, ...plan, ...(result ? { ...(recovered ? { recovered } : {}), item: withoutRaw(result.item), ...(result.comment ? { comment: withoutRaw(result.comment) } : {}) } : {}) },
    text: message,
  });
  const diff = renderChange(change);

  if (change.action === "update" && !change.changes.length) {
    // The key has to remember this run as well. Otherwise a repetition would undo what somebody changes in between.
    if (flags.text("idempotency-key") !== undefined && flags.on("yes") && !flags.on("dry-run")) {
      const { result } = await commit(true);
      if (result.replayed) return outcome(EXIT.done, "replayed", renderReceipt(result), result);
    }
    return outcome(EXIT.done, "unchanged", `${diff}. Nothing was sent.`);
  }
  const confirmHint = `Nothing was written. To apply it, add --yes${change.warnings.length ? " --accept-warnings" : ""} --expect-plan ${code}`;
  if (flags.on("dry-run")) return outcome(EXIT.done, "preview", `${diff}\n\n${confirmHint}`);

  let acceptWarnings = flags.on("accept-warnings");
  if (flags.on("yes")) {
    // With a key, the identical comment can be the one this key posted earlier. The store knows, so ask it first.
    const undecided = flags.text("idempotency-key") === undefined ? change.warnings : change.warnings.filter((warning) => warning.code !== "possible_duplicate");
    if (undecided.length && !acceptWarnings) return outcome(EXIT.unconfirmed, "unconfirmed", `${diff}\n\n${confirmHint}`);
    if (!json && (acceptWarnings || !change.warnings.length)) io.stdout(diff);
  } else {
    if (json || !io.confirm) return outcome(EXIT.unconfirmed, "unconfirmed", `${diff}\n\n${confirmHint}`);
    io.stdout(diff);
    if (!await io.confirm("Apply this change?")) return outcome(EXIT.unconfirmed, "unconfirmed", "Nothing was written.");
    // The prompt appears below the warnings, so a yes covers them.
    acceptWarnings = true;
  }
  let committed: Committed;
  try {
    committed = await commit(acceptWarnings);
  } catch (error) {
    if (change.warnings.length && !acceptWarnings && error instanceof WorkUnsupportedError) return outcome(EXIT.unconfirmed, "unconfirmed", `${diff}\n\n${confirmHint}`);
    throw error;
  }
  const { result, recovered } = committed;
  const note = connection.demo ? "\nDemo data lives in memory only and is gone when this command ends." : "";
  return outcome(EXIT.done, result.replayed ? "replayed" : "committed", `\n${renderReceipt(result, recovered)}${note}`, result, recovered);
}

async function execute(io: CliIo, command: string, id: string | undefined, flags: Flags): Promise<Outcome> {
  const provider = flags.text("provider");
  const timeoutMs = (flags.integer("timeout", 1, 600) ?? 30) * 1_000;
  if (command === "doctor") {
    const report = await doctor(io, { demo: flags.on("demo"), provider, timeoutMs });
    const code = report.ok ? EXIT.done : report.provider ? EXIT.failed : EXIT.usage;
    return { code, json: report, text: renderDoctor(report) };
  }

  const connection = connect(io.env, { demo: flags.on("demo"), provider, fetch: io.fetch });
  if (command === "mcp") {
    // Loaded on demand, because the protocol code is larger than everything else together.
    const { serveMcp } = await import("./mcp.js");
    serveMcp(io, connection, { readOnly: flags.on("read-only"), timeoutMs });
    // stdout belongs to the protocol from here on.
    return { code: EXIT.done, json: undefined, text: "" };
  }
  const key = flags.text("idempotency-key");
  if (flags.on("retry-unknown") && key === undefined) throw new UsageError("--retry-unknown needs the --idempotency-key of the earlier run");
  const client = createWorkClient({
    adapter: connection.adapter,
    ...(key !== undefined && !connection.demo ? { idempotencyStore: new FileIdempotencyStore({ directory: defaultStateDirectory(io.env), scope: connection.storeScope }) } : {}),
  });
  const call = () => ({ signal: AbortSignal.timeout(timeoutMs) });

  if (command === "list") {
    const page = await client.list(listInput(flags), call());
    const more = page.nextCursor ? `\n\nMore items: --cursor ${page.nextCursor}` : "";
    return { code: EXIT.done, json: withoutRaw(page), text: `${renderList(page.items)}${more}` };
  }
  const target = id === undefined ? "" : itemId(connection, id);
  if (command === "get") {
    const item = await client.get(target, call());
    return { code: EXIT.done, json: withoutRaw(item), text: renderItem(item) };
  }
  if (command === "comments") {
    const page = await client.listComments(target, given<ListCommentsInput>({ limit: flags.integer("limit", 1, 100), cursor: flags.text("cursor") }), call());
    const more = page.nextCursor ? `\n\nOlder comments: --cursor ${page.nextCursor}` : "";
    return { code: EXIT.done, json: withoutRaw(page), text: `${renderComments(page.items)}${more}` };
  }

  const blocked = isReadOnly(io.env) ? "WORK_SDK_READ_ONLY is set" : connection.readOnlyReason;
  if (blocked) throw new ConfigError(`Writing is disabled: ${blocked}`);
  let change: PreparedWorkChange;
  if (command === "create") {
    const input = await createInput(io, flags);
    const project = input.project ?? connection.defaultProject;
    change = await client.prepareCreate({ ...input, ...(project === undefined ? {} : { project }) });
  } else {
    let prepare: (id: string) => Promise<PreparedUpdateWorkChange | PreparedCommentWorkChange>;
    if (command === "update") {
      const input = await updateInput(io, flags);
      prepare = (id) => client.prepareUpdate(id, input, call());
    } else {
      const body = await longText(io, flags, "body");
      if (!body?.trim()) throw new UsageError("comment needs --body or --body-file");
      prepare = (id) => client.prepareComment(id, { body }, { ...call(), checkDuplicates: true });
    }
    const first = await prepare(target);
    // Linear accepts both ENG-123 and a UUID. One spelling per item keeps a repeated key recognizable.
    change = first.targetId === first.current.id ? first : await prepare(first.current.id);
  }
  return write(io, flags, connection, change, (acceptWarnings) =>
    commitOrReconcile(client, change, { idempotencyKey: key, acceptWarnings, retryUnknown: flags.on("retry-unknown"), call }));
}

/** Runs one command and returns its exit code. All output is redacted here, so no path can print a credential. */
export async function runCli(argv: readonly string[], unsafeIo: CliIo): Promise<number> {
  const redact = redactor(unsafeIo.env);
  const io: CliIo = {
    ...unsafeIo,
    stdout: (value) => unsafeIo.stdout(redact.text(value)),
    stderr: (value) => unsafeIo.stderr(redact.text(value)),
  };
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "-h" || command === "--help") {
    io.stdout(HELP);
    return command === undefined ? EXIT.usage : EXIT.done;
  }
  if (command === "-v" || command === "--version") {
    io.stdout(VERSION);
    return EXIT.done;
  }
  const json = rest.includes("--json");
  let outcome: Outcome;
  try {
    const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
    if (!spec) throw new UsageError(command.startsWith("-") ? "Put the command first, for example: work-sdk list --demo" : `Unknown command "${command}"`);
    const { flags, id } = parse(command, spec, rest);
    if (flags.on("help")) {
      io.stdout(HELP);
      return EXIT.done;
    }
    outcome = await execute(io, command, id, flags);
  } catch (error) {
    outcome = failure(error, { hasKey: rest.some((argument) => argument.startsWith("--idempotency-key")) });
    if (!json) {
      io.stderr(outcome.text);
      return outcome.code;
    }
  }
  if (outcome.json !== undefined) json ? unsafeIo.stdout(JSON.stringify(redact.value(outcome.json), null, 2)) : io.stdout(outcome.text);
  return outcome.code;
}

function parse(command: string, spec: { options: Options; id: boolean }, args: string[]): { flags: Flags; id: string | undefined } {
  let parsed;
  try {
    parsed = parseArgs({ args, options: { ...GLOBAL, ...spec.options }, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const flags = new Flags(parsed.values);
  if (!flags.on("help")) {
    if (spec.id && parsed.positionals.length !== 1) throw new UsageError(`${command} needs exactly one item id`);
    if (!spec.id && parsed.positionals.length) throw new UsageError(`Unexpected argument "${parsed.positionals[0]}"`);
  }
  return { flags, id: parsed.positionals[0] };
}
