import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    github: "src/github.ts",
    linear: "src/linear.ts",
    jira: "src/jira.ts",
    "azure-devops": "src/azure-devops.ts",
    gitlab: "src/gitlab.ts",
    "file-store": "src/file-store.ts",
    testing: "src/testing.ts",
    webhooks: "src/webhooks.ts",
  },
  format: ["esm", "cjs"],
  // Share chunks in the CommonJS build too. Otherwise every entry bundles its own error classes and
  // `instanceof WorkError` is false for errors thrown by an adapter.
  splitting: true,
  dts: true,
  clean: true,
  sourcemap: true,
  treeshake: true,
  target: "node20",
});
