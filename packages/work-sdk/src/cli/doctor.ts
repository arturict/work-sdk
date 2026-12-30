import { Buffer } from "node:buffer";
import { WorkError } from "../errors.js";
import { httpError, providerFetch, readBody } from "../http.js";
import { type Connection, ConfigError, connect, type Env, isReadOnly, PROVIDERS, read, readVariable, selectProvider } from "./connection.js";
import type { CliIo } from "./io.js";
import { safeText } from "./render.js";

export interface DoctorCheck {
  name: "provider" | "configuration" | "access" | "writes";
  status: "ok" | "warn" | "fail";
  message: string;
}

export interface DoctorReport {
  ok: boolean;
  provider?: string;
  scope?: string;
  variables: Array<{ provider: string; name: string; set: boolean; note: string }>;
  checks: DoctorCheck[];
}

/** Reports which variables exist by name only. Values never enter the report. */
function variables(env: Env, providers: readonly string[]): DoctorReport["variables"] {
  return PROVIDERS.filter((spec) => providers.includes(spec.provider)).flatMap((spec) =>
    spec.variables.map((variable) => ({
      provider: spec.provider,
      name: variable.name,
      set: readVariable(env, variable) !== undefined,
      note: variable.note,
    })));
}

/** Jira answers searches with invalid credentials as an anonymous visitor, so only the profile endpoint proves the login. */
async function verifyJiraLogin(io: CliIo, signal: AbortSignal): Promise<void> {
  const email = read(io.env, "JIRA_EMAIL");
  const token = read(io.env, "JIRA_API_TOKEN");
  const authorization = email && token
    ? `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`
    : `Bearer ${read(io.env, "JIRA_ACCESS_TOKEN")}`;
  const url = `${read(io.env, "JIRA_BASE_URL")!.replace(/\/$/, "")}/rest/api/3/myself`;
  const response = await providerFetch(io.fetch ?? globalThis.fetch, "jira", "Jira", url, {
    headers: { accept: "application/json", authorization },
    signal,
  });
  const body = await readBody(response);
  // Scoped OAuth tokens may read issues without being allowed to read the profile.
  if (!response.ok && response.status !== 403) httpError("jira", response, body, { label: "Jira" });
}

export async function doctor(io: CliIo, options: { demo: boolean; provider: string | undefined; timeoutMs: number }): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const everyProvider = PROVIDERS.map((spec) => spec.provider);
  let connection: Connection;
  try {
    connection = connect(io.env, { demo: options.demo, provider: options.provider, fetch: io.fetch });
  } catch (error) {
    if (!(error instanceof ConfigError) && !(error instanceof WorkError)) throw error;
    let shown = everyProvider;
    try {
      shown = [selectProvider(io.env, options.provider).provider];
    } catch { /* No single provider was chosen, so every variable is relevant. */ }
    checks.push({ name: "provider", status: "fail", message: error.message });
    return { ok: false, variables: variables(io.env, shown), checks };
  }

  const { adapter } = connection;
  checks.push({ name: "provider", status: "ok", message: connection.demo ? "Demo data in memory, no account needed" : `${adapter.provider} (${connection.scope})` });

  try {
    const signal = AbortSignal.timeout(options.timeoutMs);
    if (adapter.provider === "jira") await verifyJiraLogin(io, signal);
    await adapter.list({ limit: 1 }, { signal });
    const message = connection.demo || connection.readOnlyReason ? "Reading works without a token" : "The credentials were accepted and reading works";
    checks.push({ name: "access", status: "ok", message });
  } catch (error) {
    if (!(error instanceof WorkError)) throw error;
    checks.push({ name: "access", status: "fail", message: `${safeText(error.message)} (${error.code})` });
  }

  if (isReadOnly(io.env)) checks.push({ name: "writes", status: "warn", message: "Disabled by WORK_SDK_READ_ONLY" });
  else if (connection.readOnlyReason) checks.push({ name: "writes", status: "warn", message: `Disabled: ${connection.readOnlyReason}` });
  else if (!connection.demo) {
    const createHint = adapter.capabilities.create ? "" : " Creating is unavailable: LINEAR_TEAM_ID is not set.";
    checks.push({ name: "writes", status: "warn", message: `Not tested, because only a real write could prove the permission.${createHint}` });
  }
  return {
    ok: checks.every((check) => check.status !== "fail"),
    provider: adapter.provider,
    scope: connection.scope,
    variables: connection.demo ? [] : variables(io.env, [adapter.provider]),
    checks,
  };
}

export function renderDoctor(report: DoctorReport): string {
  const mark = { ok: "ok  ", warn: "note", fail: "FAIL" };
  const output = report.checks.map((check) => `${mark[check.status]}  ${check.name.padEnd(8)}  ${check.message}`);
  let provider = "";
  for (const variable of report.variables) {
    if (variable.provider !== provider) {
      provider = variable.provider;
      output.push("", provider);
    }
    output.push(`  ${variable.set ? "set    " : "not set"}  ${variable.name.padEnd(26)} ${variable.note}`);
  }
  return output.join("\n");
}
