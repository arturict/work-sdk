import { existsSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";

// The Node.js 20 job in CI copies the tests next to a bare Vitest install, without the bundled MCP SDK.
// There, scripts/pack-smoke.mjs covers the MCP server by driving the packed command.
const withoutMcpSdk = existsSync(new URL("./node_modules/@modelcontextprotocol", import.meta.url)) ? [] : ["test/mcp.test.ts"];

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...withoutMcpSdk],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      // Provider adapters have their own protocol-focused suites. These global
      // thresholds intentionally measure the dependency-free core only, so a
      // newly added adapter cannot make the fast core coverage gate misleading.
      include: ["src/{client,errors,http,internal,store}.ts"],
      thresholds: { lines: 85, functions: 85, statements: 85, branches: 75 },
    },
  },
});
