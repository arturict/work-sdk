#!/usr/bin/env node
import { nodeIo } from "./io.js";
import { runCli } from "./run.js";

process.exitCode = await runCli(process.argv.slice(2), nodeIo());
