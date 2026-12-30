import { azureDevOps } from "../azure-devops.js";
import { WorkValidationError } from "../errors.js";
import { github } from "../github.js";
import { gitlab } from "../gitlab.js";
import type { WorkFetch } from "../http.js";
import { jira } from "../jira.js";
import { linear } from "../linear.js";
import type { WorkAdapter } from "../types.js";
import { demoAdapter } from "./demo.js";

export type Env = Readonly<Record<string, string | undefined>>;

/** A missing or contradictory setup, reported before any request is made. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface Connection {
  adapter: WorkAdapter;
  /** Identifies the tracker and container, for example `github:acme/web`. Never contains a credential. */
  scope: string;
  /** The same tracker in one canonical spelling, including its host, so that idempotency keys never cross servers. */
  storeScope: string;
  demo: boolean;
  /** Where new items go when the caller names no project. Shown in the diff, because the tracker holds several. */
  defaultProject?: string;
  /** Set when the configuration can only read. */
  readOnlyReason?: string;
}

/** Only the host ignores case. A trailing slash or an explicit default port is the same server. */
function endpoint(url: string): string {
  try {
    const { protocol, host, pathname } = new URL(url);
    return `${protocol}//${host}${pathname.replace(/\/+$/, "")}`;
  } catch {
    return url;
  }
}

export interface VariableSpec {
  name: string;
  note: string;
  /** Other names that satisfy the same setting. */
  aliases?: readonly string[];
  secret?: boolean;
}

export interface ProviderSpec {
  provider: string;
  label: string;
  variables: readonly VariableSpec[];
  /** Describes each requirement the environment does not meet yet. */
  missing(env: Env): string[];
  connect(env: Env, fetch: WorkFetch | undefined): Omit<Connection, "demo">;
}

export function readVariable(env: Env, variable: VariableSpec): string | undefined {
  return read(env, variable.name, ...(variable.aliases ?? []));
}

/** Blank values count as unset, and pasted secrets often end in a newline. */
export function read(env: Env, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function need(env: Env, requirements: ReadonlyArray<readonly [satisfied: boolean, description: string]>): string[] {
  return requirements.filter(([satisfied]) => !satisfied).map(([, description]) => description);
}

function githubRepository(env: Env): { owner: string; repo: string } | undefined {
  const combined = read(env, "GITHUB_REPOSITORY");
  if (combined) {
    const [owner, repo, ...rest] = combined.split("/");
    if (!owner || !repo || rest.length) throw new ConfigError("GITHUB_REPOSITORY must look like owner/repo");
    return { owner, repo };
  }
  const owner = read(env, "GITHUB_OWNER");
  const repo = read(env, "GITHUB_REPO");
  return owner && repo ? { owner, repo } : undefined;
}

export const PROVIDERS: readonly ProviderSpec[] = [
  {
    provider: "github",
    label: "GitHub Issues",
    variables: [
      { name: "GITHUB_REPOSITORY", note: "owner/repo (or GITHUB_OWNER and GITHUB_REPO)", aliases: ["GITHUB_REPO"] },
      { name: "GITHUB_TOKEN", note: "or GH_TOKEN; without it only public issues can be read", aliases: ["GH_TOKEN"], secret: true },
      { name: "GITHUB_API_URL", note: "optional, for GitHub Enterprise Server" },
    ],
    missing: (env) => need(env, [[githubRepository(env) !== undefined, "GITHUB_REPOSITORY (owner/repo)"]]),
    connect(env, fetch) {
      const target = githubRepository(env)!;
      const token = read(env, "GITHUB_TOKEN", "GH_TOKEN");
      const apiBaseUrl = read(env, "GITHUB_API_URL");
      return {
        adapter: github({ ...target, ...(token ? { token } : {}), ...(apiBaseUrl ? { apiBaseUrl } : {}), ...(fetch ? { fetch } : {}) }),
        scope: `github:${target.owner}/${target.repo}`,
        storeScope: `github:${endpoint(apiBaseUrl ?? "https://api.github.com")}:${`${target.owner}/${target.repo}`.toLowerCase()}`,
        ...(token ? {} : { readOnlyReason: "GITHUB_TOKEN is not set, so only public issues can be read" }),
      };
    },
  },
  {
    provider: "gitlab",
    label: "GitLab",
    variables: [
      { name: "GITLAB_PROJECT", note: "group/project, not the numeric project ID" },
      { name: "GITLAB_TOKEN", note: "personal, project, or group access token", secret: true },
      { name: "GITLAB_OAUTH_TOKEN", note: "instead of GITLAB_TOKEN", secret: true },
      { name: "GITLAB_API_BASE_URL", note: "optional, for GitLab Self-Managed (…/api/v4)" },
    ],
    missing: (env) => need(env, [
      [read(env, "GITLAB_PROJECT") !== undefined, "GITLAB_PROJECT"],
      [read(env, "GITLAB_TOKEN", "GITLAB_OAUTH_TOKEN") !== undefined, "GITLAB_TOKEN"],
    ]),
    connect(env, fetch) {
      const project = read(env, "GITLAB_PROJECT")!;
      // Items are named by path. With a number, neither a foreign identifier nor a key used under the path is recognized.
      if (!project.includes("/")) throw new ConfigError("GITLAB_PROJECT must be the path of the project, such as group/project, not its numeric ID");
      const token = read(env, "GITLAB_TOKEN");
      const apiBaseUrl = read(env, "GITLAB_API_BASE_URL");
      return {
        adapter: gitlab({
          project,
          auth: token ? { type: "private-token", token } : { type: "oauth", token: read(env, "GITLAB_OAUTH_TOKEN")! },
          ...(apiBaseUrl ? { apiBaseUrl } : {}),
          ...(fetch ? { fetch } : {}),
        }),
        scope: `gitlab:${project}`,
        storeScope: `gitlab:${endpoint(apiBaseUrl ?? "https://gitlab.com/api/v4")}:${project.toLowerCase()}`,
      };
    },
  },
  {
    provider: "linear",
    label: "Linear",
    variables: [
      { name: "LINEAR_API_KEY", note: "personal API key", secret: true },
      { name: "LINEAR_ACCESS_TOKEN", note: "OAuth token, instead of LINEAR_API_KEY", secret: true },
      { name: "LINEAR_TEAM_ID", note: "team UUID; optional for reading, required to create issues" },
    ],
    missing: (env) => need(env, [[read(env, "LINEAR_API_KEY", "LINEAR_ACCESS_TOKEN") !== undefined, "LINEAR_API_KEY"]]),
    connect(env, fetch) {
      const apiKey = read(env, "LINEAR_API_KEY");
      const teamId = read(env, "LINEAR_TEAM_ID");
      return {
        adapter: linear({
          ...(apiKey ? { apiKey } : { accessToken: read(env, "LINEAR_ACCESS_TOKEN")! }),
          ...(teamId ? { teamId } : {}),
          ...(fetch ? { fetch } : {}),
        }),
        scope: teamId ? `linear:${teamId}` : "linear",
        storeScope: teamId ? `linear:${teamId}`.toLowerCase() : "linear",
      };
    },
  },
  {
    provider: "jira",
    label: "Jira Cloud",
    variables: [
      { name: "JIRA_BASE_URL", note: "https://your-site.atlassian.net" },
      { name: "JIRA_EMAIL", note: "account that owns the API token" },
      { name: "JIRA_API_TOKEN", note: "API token", secret: true },
      { name: "JIRA_ACCESS_TOKEN", note: "OAuth token, instead of JIRA_EMAIL and JIRA_API_TOKEN", secret: true },
      { name: "JIRA_PROJECT_KEY", note: "optional for reading, required to create issues" },
      { name: "JIRA_SITE_URL", note: "optional, for issue links behind the api.atlassian.com gateway" },
    ],
    missing(env) {
      const oauth = read(env, "JIRA_ACCESS_TOKEN") !== undefined;
      return need(env, [
        [read(env, "JIRA_BASE_URL") !== undefined, "JIRA_BASE_URL"],
        [oauth || read(env, "JIRA_EMAIL") !== undefined, "JIRA_EMAIL"],
        [oauth || read(env, "JIRA_API_TOKEN") !== undefined, "JIRA_API_TOKEN"],
      ]);
    },
    connect(env, fetch) {
      const baseUrl = read(env, "JIRA_BASE_URL")!;
      const email = read(env, "JIRA_EMAIL");
      const apiToken = read(env, "JIRA_API_TOKEN");
      const projectKey = read(env, "JIRA_PROJECT_KEY");
      const siteUrl = read(env, "JIRA_SITE_URL");
      return {
        adapter: jira({
          baseUrl,
          ...(email && apiToken ? { email, apiToken } : { accessToken: read(env, "JIRA_ACCESS_TOKEN")! }),
          ...(projectKey ? { projectKey } : {}),
          ...(siteUrl ? { siteUrl } : {}),
          ...(fetch ? { fetch } : {}),
        }),
        ...(projectKey ? { defaultProject: projectKey } : {}),
        // Issue keys are unique on a site, and a new issue names its project, so the project key is left out.
        storeScope: `jira:${endpoint(baseUrl)}`,
        scope: `jira:${baseUrl.replace(/^https?:\/\/(?:[^/@]*@)?/, "").replace(/\/$/, "")}${projectKey ? `/${projectKey}` : ""}`,
      };
    },
  },
  {
    provider: "azure-devops",
    label: "Azure DevOps",
    variables: [
      { name: "AZURE_DEVOPS_ORGANIZATION", note: "organization name" },
      { name: "AZURE_DEVOPS_PROJECT", note: "project name" },
      { name: "AZURE_DEVOPS_TOKEN", note: "Microsoft Entra access token", secret: true },
      { name: "AZURE_DEVOPS_PAT", note: "personal access token, instead of AZURE_DEVOPS_TOKEN", secret: true },
    ],
    missing: (env) => need(env, [
      [read(env, "AZURE_DEVOPS_ORGANIZATION") !== undefined, "AZURE_DEVOPS_ORGANIZATION"],
      [read(env, "AZURE_DEVOPS_PROJECT") !== undefined, "AZURE_DEVOPS_PROJECT"],
      [read(env, "AZURE_DEVOPS_TOKEN", "AZURE_DEVOPS_PAT") !== undefined, "AZURE_DEVOPS_TOKEN or AZURE_DEVOPS_PAT"],
    ]),
    connect(env, fetch) {
      const organization = read(env, "AZURE_DEVOPS_ORGANIZATION")!;
      const project = read(env, "AZURE_DEVOPS_PROJECT")!;
      const entra = read(env, "AZURE_DEVOPS_TOKEN");
      return {
        adapter: azureDevOps({
          organization,
          project,
          auth: entra ? { type: "entra", token: entra } : { type: "pat", token: read(env, "AZURE_DEVOPS_PAT")! },
          ...(fetch ? { fetch } : {}),
        }),
        scope: `azure-devops:${organization}/${project}`,
        storeScope: `azure-devops:${organization}/${project}`.toLowerCase(),
      };
    },
  },
];

/** Picks the provider named explicitly, or the only one whose variables are complete. Never guesses between two. */
export function selectProvider(env: Env, requested: string | undefined): ProviderSpec {
  const name = requested ?? read(env, "WORK_SDK_PROVIDER");
  if (name !== undefined) {
    const spec = PROVIDERS.find((candidate) => candidate.provider === name);
    if (!spec) throw new ConfigError(`Unknown provider "${name}". Use one of: ${PROVIDERS.map((item) => item.provider).join(", ")}`);
    return spec;
  }
  const complete = PROVIDERS.filter((spec) => spec.missing(env).length === 0);
  if (complete.length === 1) return complete[0]!;
  if (complete.length > 1) {
    throw new ConfigError(`Several providers are configured (${complete.map((spec) => spec.provider).join(", ")}). Choose one with --provider or WORK_SDK_PROVIDER.`);
  }
  const started = PROVIDERS.filter((spec) => spec.variables.some((variable) => variable.secret && readVariable(env, variable) !== undefined));
  const hint = started.map((spec) => `${spec.label} still needs ${spec.missing(env).join(", ")}.`).join(" ");
  throw new ConfigError(`No provider is configured. ${hint || "`work-sdk doctor` lists the variables, and --demo works without an account."}`);
}

export function connect(env: Env, options: { demo?: boolean; provider?: string | undefined; fetch?: WorkFetch | undefined } = {}): Connection {
  if (options.demo) return { adapter: demoAdapter(), scope: "demo", storeScope: "demo", demo: true };
  const spec = selectProvider(env, options.provider);
  const missing = spec.missing(env);
  if (missing.length) throw new ConfigError(`${spec.label} still needs ${missing.join(", ")}.`);
  return { ...spec.connect(env, options.fetch), demo: false };
}

export function isReadOnly(env: Env): boolean {
  return /^(1|true|yes)$/i.test(read(env, "WORK_SDK_READ_ONLY") ?? "");
}

/**
 * Lists print identifiers such as `acme/web#12`, but GitHub, GitLab, and Azure DevOps read items by bare number.
 * An identifier of another container is rejected instead of silently reading the same number here.
 */
export function itemId(connection: Connection, input: string): string {
  const match = /^(.*)#(\d+)$/.exec(input.trim());
  if (!match || connection.demo) return input.trim();
  const [, container, number] = match;
  const expected = connection.scope.slice(connection.scope.indexOf(":") + 1);
  const accepted = connection.adapter.provider === "azure-devops" ? [expected, expected.split("/").at(-1)!] : [expected];
  if (container && !accepted.some((name) => name.toLowerCase() === container.toLowerCase())) {
    throw new WorkValidationError(`${input} is outside the configured ${expected}`, { provider: connection.adapter.provider });
  }
  return number!;
}

export interface Redactor {
  /** Removes every configured credential from plain text. */
  text(value: string): string;
  /** Does the same in every string of a structure. Use it before serializing, because JSON escapes quotes and backslashes. */
  value<T>(value: T): T;
}

export function redactor(env: Env): Redactor {
  const secrets = PROVIDERS.flatMap((spec) => spec.variables)
    .filter((variable) => variable.secret)
    .flatMap((variable) => [variable.name, ...(variable.aliases ?? [])].map((name) => read(env, name)))
    .filter((value): value is string => value !== undefined)
    // Providers may quote a request inside their error message, where the credential is escaped once more.
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
    .sort((left, right) => right.length - left.length);
  const text = (value: string): string => secrets.reduce((result, secret) => result.replaceAll(secret, "[redacted]"), value);
  const value = (entry: unknown): unknown => typeof entry === "string" ? text(entry)
    : Array.isArray(entry) ? entry.map(value)
      : typeof entry === "object" && entry !== null ? Object.fromEntries(Object.entries(entry).map(([key, inner]) => [key, value(inner)]))
        : entry;
  return { text, value: value as Redactor["value"] };
}
