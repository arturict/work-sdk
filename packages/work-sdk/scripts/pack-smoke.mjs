import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

/** Drives the packed server through the official client, as an agent host would. */
async function smokeMcp(bin, env) {
  const client = new Client({ name: "pack-smoke", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp", "--demo"], env, stderr: "pipe" }));
  try {
    const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    await call("get", { id: "DEMO-1" });
    const plan = await call("prepare_update", { id: "DEMO-1", state: "completed" });
    const receipt = await call("commit", { plan_id: plan.plan_id, summary: plan.summary });
    const item = await call("get", { id: "DEMO-1" });
    if (receipt.status !== "committed" || item.state !== "completed") throw new Error(`MCP smoke failed: ${JSON.stringify(receipt)}`);
  } finally {
    await client.close();
  }
}

/** Real processes compete for the same keys, and one dies in the middle of a write. */
async function smokeFileStore(temp) {
  const log = join(temp, "writes.log");
  const directory = join(temp, "state");
  writeFileSync(join(temp, "worker.mjs"), `
    import { appendFileSync } from "node:fs";
    import { createWorkClient } from "work-sdk";
    import { FileIdempotencyStore } from "work-sdk/file-store";
    import { memoryWorkAdapter, workItemFixture } from "work-sdk/testing";
    const [,, mode, start] = process.argv;
    const memory = memoryWorkAdapter();
    const adapter = { ...memory, get: async (id) => workItemFixture({ id }), create: async (input) => {
      appendFileSync(${JSON.stringify(log)}, input.title + "\\n");
      if (mode === "crash") process.kill(process.pid, "SIGKILL");
      return memory.create(input);
    } };
    const work = createWorkClient({ adapter, idempotencyStore: new FileIdempotencyStore({ scope: "smoke", directory: ${JSON.stringify(directory)} }) });
    const commit = async (key) => {
      try { return (await work.commit(await work.prepareCreate({ title: key }), { idempotencyKey: key })).replayed ? "replayed" : "written"; }
      catch (error) { return error.code ?? String(error); }
    };
    while (Date.now() < Number(start)) { /* Every process starts at the same moment. */ }
    const results = [];
    if (mode === "race") for (let key = 0; key < 50; key++) results.push(await commit("key-" + key));
    else results.push(await commit("crash"));
    console.log(JSON.stringify(results));
  `);
  const run = (mode, start = 0) => new Promise((done, fail) => {
    const child = spawn(process.execPath, ["worker.mjs", mode, String(start)], { cwd: temp, stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.on("error", fail);
    child.on("close", () => done(output ? JSON.parse(output) : undefined));
  });
  const results = (await Promise.all(Array.from({ length: 6 }, () => run("race", Date.now() + 1_500)))).flat();
  const writes = readFileSync(log, "utf8").trim().split("\n");
  const unexpected = results.filter((result) => !["written", "replayed", "in_flight"].includes(result));
  if (writes.length !== 50 || new Set(writes).size !== 50 || results.filter((result) => result === "written").length !== 50 || unexpected.length) {
    throw new Error(`Processes shared keys wrongly: ${writes.length} writes, ${JSON.stringify(unexpected)}`);
  }
  if (await run("crash") !== undefined) throw new Error("The crashing process did not crash");
  const [after] = await run("again");
  if (after !== "ambiguous") throw new Error(`After a crash the key was ${after}`);
}

const cwd = resolve(import.meta.dirname, "..");
const temp = mkdtempSync(join(tmpdir(), "work-sdk-pack-"));
const npm = process.platform === "win32" ? process.execPath : "npm";
const npmPrefix = process.platform === "win32"
  ? [join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")]
  : [];

try {
  const output = execFileSync(npm, [...npmPrefix, "pack", "--json", "--ignore-scripts", "--pack-destination", temp], {
    cwd,
    encoding: "utf8",
  });
  const [{ filename }] = JSON.parse(output);
  const tarball = join(temp, filename);
  writeFileSync(join(temp, "package.json"), JSON.stringify({ type: "module", private: true }));
  execFileSync(npm, [...npmPrefix, "install", "--ignore-scripts", tarball], {
    cwd: temp,
    stdio: "pipe",
  });
  const smoke = `
    import { createWorkClient, MemoryIdempotencyStore } from "work-sdk";
    import { github } from "work-sdk/github";
    import { gitlab } from "work-sdk/gitlab";
    import { linear } from "work-sdk/linear";
    import { jira } from "work-sdk/jira";
    import { azureDevOps } from "work-sdk/azure-devops";
    import { FileIdempotencyStore } from "work-sdk/file-store";
    import { memoryWorkAdapter } from "work-sdk/testing";
    import { verifyWebhook } from "work-sdk/webhooks";
    const client = createWorkClient({ adapter: memoryWorkAdapter(), idempotencyStore: new MemoryIdempotencyStore() });
    if (client.provider !== "memory" || !github || !gitlab || !linear || !jira || !azureDevOps || !verifyWebhook || !FileIdempotencyStore) process.exit(1);
  `;
  writeFileSync(join(temp, "smoke.mjs"), smoke);
  execFileSync(process.execPath, ["smoke.mjs"], { cwd: temp, stdio: "pipe" });
  const entries = ["work-sdk", ...["github", "gitlab", "linear", "jira", "azure-devops", "file-store", "testing", "webhooks"].map((name) => `work-sdk/${name}`)];
  writeFileSync(join(temp, "smoke.cjs"), `
    const { createWorkClient, WorkAuthenticationError, WorkNotFoundError } = require("work-sdk");
    const { memoryWorkAdapter } = require("work-sdk/testing");
    const { verifyWebhook } = require("work-sdk/webhooks");
    if (createWorkClient({ adapter: memoryWorkAdapter() }).provider !== "memory") process.exit(1);
    for (const entry of ${JSON.stringify(entries)}) if (!Object.keys(require(entry)).length) process.exit(1);
    try { verifyWebhook({ provider: "github", secret: "s" }, { headers: {}, body: "{}" }); process.exit(1); }
    catch (error) { if (!(error instanceof WorkAuthenticationError)) process.exit(1); }
    memoryWorkAdapter().get("missing").then(() => process.exit(1), (error) => {
      if (!(error instanceof WorkNotFoundError)) process.exit(1);
    });
  `);
  execFileSync(process.execPath, ["smoke.cjs"], { cwd: temp, stdio: "pipe" });
  // The command must work in an empty directory, without provider variables and without a prompt.
  const bin = join(temp, "node_modules", "work-sdk", "dist", "cli", "main.js");
  const clean = { PATH: process.env.PATH };
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { cwd: temp, encoding: "utf8", env: clean, input: "" });
  const expectCli = (args, code, pattern) => {
    const result = cli(...args);
    if (result.status !== code || !pattern.test(result.stdout + result.stderr)) {
      throw new Error(`work-sdk ${args.join(" ")} exited with ${result.status}:\n${result.stdout}${result.stderr}`);
    }
  };
  const manifest = JSON.parse(readFileSync(join(temp, "node_modules", "work-sdk", "package.json"), "utf8"));
  if (manifest.name !== "work-sdk") throw new Error("Packed manifest has the wrong name");
  if (manifest.dependencies) throw new Error("The library must not gain runtime dependencies");
  expectCli(["--version"], 0, new RegExp(`^${manifest.version}\\s*$`));
  expectCli(["list", "--demo"], 0, /DEMO-1/);
  expectCli(["update", "DEMO-1", "--state", "completed", "--demo"], 3, /Nothing was written/);
  expectCli(["comment", "DEMO-1", "--body", "Hi", "--demo", "--yes", "--json"], 0, /"status": "committed"/);
  expectCli(["doctor"], 2, /GITHUB_REPOSITORY/);
  execFileSync(npm, [...npmPrefix, "exec", "--offline", "--", "work-sdk", "list", "--demo"], { cwd: temp, stdio: "pipe" });
  await smokeMcp(bin, clean);
  await smokeFileStore(temp);
  // The first sample in the README promises to run as it is.
  const [, sample] = readFileSync(join(temp, "node_modules", "work-sdk", "README.md"), "utf8").match(/```js\r?\n([\s\S]*?)```/);
  writeFileSync(join(temp, "demo.mjs"), sample);
  const demo = execFileSync(process.execPath, ["demo.mjs"], { cwd: temp, encoding: "utf8", env: clean });
  if (!/completed[\s\S]*WorkConflictError/.test(demo)) throw new Error(`The README sample printed:\n${demo}`);
  // Agents run the documented commands literally, so run them too, against the demo data.
  writeFileSync(join(temp, "notes.md"), "From a file\n");
  for (const document of ["README.md", "skills/work-sdk/SKILL.md", "apps/web/content/docs/reference/cli.mdx", "apps/web/content/docs/guides/mcp.mdx"]) {
    const commands = [...readFileSync(resolve(cwd, "../..", document), "utf8").matchAll(/npx (?:-y )?work-sdk ([^\r\n`]+)/g)];
    if (!commands.length) throw new Error(`${document} contains no commands`);
    let plan;
    for (const [, line] of commands) {
      const args = line.match(/"[^"]*"|\S+/g).map((part) => part.replaceAll('"', "").replace("$PLAN", plan).replace(/^123$/, "DEMO-1"));
      // The server itself was already driven above. Its flags still have to parse.
      if (args[0] === "mcp") {
        expectCli([...args, "--help"], 0, /Usage: work-sdk/);
        continue;
      }
      if (!args[0].startsWith("-") && !args.includes("--demo")) args.push("--demo");
      const result = cli(...args);
      const preview = ["create", "update", "comment"].includes(args[0]) && !args.includes("--yes");
      if (result.status !== (preview ? 3 : 0)) throw new Error(`${document}: work-sdk ${args.join(" ")} exited with ${result.status}:\n${result.stdout}${result.stderr}`);
      if (args.includes("--json")) plan = JSON.parse(result.stdout).plan ?? plan;
    }
  }
  console.log(`Packed consumer smoke passed for ${manifest.name}@${manifest.version}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
