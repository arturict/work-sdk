import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

// A separate build, so nothing the command line needs can end up in a chunk of the library.
export default defineConfig({
  entry: { main: "src/cli/main.ts" },
  outDir: "dist/cli",
  format: ["esm"],
  splitting: true,
  clean: true,
  metafile: true,
  treeshake: true,
  target: "node20",
  define: { __WORK_SDK_VERSION__: JSON.stringify(version) },
});
