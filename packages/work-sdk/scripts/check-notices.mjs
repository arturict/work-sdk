// The command bundles the MCP SDK, whose licenses must travel with the package. This fails the build
// when a bundled package is missing from THIRD_PARTY_NOTICES.md, for example after an upgrade.
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const metafile = join(root, "dist", "cli", "metafile-esm.json");
const { outputs } = JSON.parse(readFileSync(metafile, "utf8"));
rmSync(metafile);

const packageOf = (path) => {
  const parts = path.split("node_modules/").at(-1).split("/");
  return parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};
const bundled = new Set();
const inputs = Object.values(outputs).flatMap((output) => Object.entries(output.inputs));
for (const [path, { bytesInOutput }] of inputs) {
  if (!path.includes("node_modules/") || !bytesInOutput) continue;
  bundled.add(packageOf(path));
  // The MCP SDK ships files that already contain other packages and marks them with region comments.
  for (const [, region] of readFileSync(resolve(root, path), "utf8").matchAll(/^\/\/#region (\S*node_modules\/\S+)/gm)) bundled.add(packageOf(region));
}

const notices = readFileSync(join(root, "THIRD_PARTY_NOTICES.md"), "utf8");
const listed = new Set([...notices.matchAll(/^- `([^`]+)`/gm)].map(([, name]) => name));
const missing = [...bundled].filter((name) => !listed.has(name));
if (missing.length) {
  console.error(`THIRD_PARTY_NOTICES.md does not cover these bundled packages: ${missing.join(", ")}`);
  process.exit(1);
}
console.log(`Notices cover all ${bundled.size} bundled packages`);
