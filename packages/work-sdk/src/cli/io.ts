import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import type { WorkFetch } from "../http.js";

/** Everything the CLI touches outside its own process memory, injectable for tests. */
export interface CliIo {
  env: Readonly<Record<string, string | undefined>>;
  stdout(text: string): void;
  stderr(text: string): void;
  readStdin(): Promise<string>;
  /** Undefined when nobody can answer a prompt, for example in CI or under an agent. */
  confirm?: (question: string) => Promise<boolean>;
  fetch?: WorkFetch;
}

export function nodeIo(): CliIo {
  // A closed pipe such as `work-sdk list | head` is not an error.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
  return {
    env: process.env,
    stdout: (value) => { process.stdout.write(`${value}\n`); },
    stderr: (value) => { process.stderr.write(`${value}\n`); },
    readStdin: () => text(process.stdin),
    ...(process.stdin.isTTY && process.stderr.isTTY ? { confirm: askOnTerminal } : {}),
  };
}

async function askOnTerminal(question: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    // Closing the prompt with Ctrl+D or Ctrl+C never settles question(), so treat it as a no.
    const closed = new Promise<string>((resolve) => prompt.once("close", () => resolve("")));
    const answer = await Promise.race([prompt.question(`${question} [y/N] `), closed]);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}
