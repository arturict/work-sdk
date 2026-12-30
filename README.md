# Work SDK

**If someone edits an issue while an agent is working on it, the agent can overwrite that edit. Work SDK shows every change as a diff first and checks again right before the write. If the issue has changed since, it writes nothing.**

For GitHub, GitLab, Linear, and Jira, a very small window remains between that check and the write. Azure DevOps updates are atomic. [Limits](#what-it-does-not-do)

One TypeScript API, command line, and MCP server for GitHub Issues, GitLab, Linear, Jira Cloud, and Azure DevOps.

[![npm version](https://img.shields.io/npm/v/work-sdk)](https://www.npmjs.com/package/work-sdk)
[![CI](https://github.com/arturict/work-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/arturict/work-sdk/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/work-sdk)](https://github.com/arturict/work-sdk/blob/main/LICENSE)

```bash
npm install work-sdk
```

This runs as it is, without an account. Save it as `demo.mjs` and start it with `node demo.mjs`:

```js
import { createWorkClient } from "work-sdk";
import { memoryWorkAdapter, workItemFixture } from "work-sdk/testing";

const adapter = memoryWorkAdapter({ items: [workItemFixture({ id: "1", title: "Fix the retry" })] });
const work = createWorkClient({ adapter });

const plan = await work.prepareUpdate("1", { state: "completed" }); // writes nothing
console.log(plan.changes); // the diff, field by field

await adapter.update("1", { title: "Fix the retry today" }); // somebody else edits the item

await work.commit(plan).catch((error) => console.log(error.name)); // WorkConflictError
```

For a real tracker, replace the memory adapter with [one of five providers](#providers).

## Command line

```bash
npx work-sdk list --demo
npx work-sdk update DEMO-1 --state completed --demo
```

`--demo` needs no account. The second command prints the diff and asks before it writes. In a script it writes nothing without `--yes`.

```text
Update DEMO-1: state
  state
    - In progress
    + completed
```

For your own tracker, set the variables of your provider and check them:

```bash
export GITHUB_REPOSITORY=acme/web GITHUB_TOKEN=…
npx work-sdk doctor
npx work-sdk list --state open
npx work-sdk comment 123 --body "Fixed in the last release."
```

Public GitHub issues can be read without a token. The commands that read or write items print one JSON document with `--json`. [All commands and variables](https://work-sdk.vercel.app/docs/reference/cli)

## MCP server

```bash
claude mcp add work-sdk -- npx -y work-sdk mcp
codex mcp add work-sdk -- npx -y work-sdk mcp
```

The agent gets the tools `list`, `get`, `list_comments`, `prepare_create`, `prepare_update`, `prepare_comment`, and `commit`, as far as the provider and its configuration allow them. Only `commit` writes. It accepts only a prepared plan, and its approval prompt shows what is about to be written, long texts shortened. An update is refused when the check before the write finds that the item changed since the agent last read it. Add `--read-only` to leave out all writes, or `--demo` to try it without an account. [Setup for other hosts](https://work-sdk.vercel.app/docs/guides/mcp)

## Agent skill

```bash
npx skills add arturict/work-sdk
```

[The skill](https://github.com/arturict/work-sdk/blob/main/skills/work-sdk/SKILL.md) teaches an agent to set up Work SDK, to preview before it writes, and to stop when the outcome of a write is unknown.

## Providers

```ts
import { createWorkClient } from "work-sdk";
import { github } from "work-sdk/github";

const work = createWorkClient({
  adapter: github({ token: process.env.GITHUB_TOKEN!, owner: "acme", repo: "web" }),
});
```

| Provider | Import | Stale updates |
| --- | --- | --- |
| [GitHub Issues](https://work-sdk.vercel.app/docs/providers/github) | `work-sdk/github` | Checked directly before the write |
| [GitLab.com and Self-Managed](https://work-sdk.vercel.app/docs/providers/gitlab) | `work-sdk/gitlab` | Checked directly before the write |
| [Linear](https://work-sdk.vercel.app/docs/providers/linear) | `work-sdk/linear` | Checked directly before the write |
| [Jira Cloud](https://work-sdk.vercel.app/docs/providers/jira) | `work-sdk/jira` | Checked directly before the write |
| [Azure DevOps](https://work-sdk.vercel.app/docs/providers/azure-devops) | `work-sdk/azure-devops` | Refused by Azure DevOps itself, atomically |

A field that a provider cannot represent appears as a warning in the prepared change, and `work.capabilities` lists what the adapter supports.

## Webhooks

```ts
import { receiveWebhook } from "work-sdk/webhooks";

const event = receiveWebhook(
  { provider: "github", secret: process.env.GITHUB_WEBHOOK_SECRET! },
  { headers: request.headers, body: await request.text() },
);
if (event?.type === "comment.created") console.log(event.item.identifier, event.comment?.body);
```

It verifies the request and returns one typed event for all five providers. They do not prove the same things: Azure DevOps, for example, signs nothing. `event.verification` tells you what was checked. [What each provider signs](https://work-sdk.vercel.app/docs/reference/webhooks)

## How writes stay safe

1. **Prepare** reads the current item and returns the diff, the warnings, and the revision. It writes nothing.
2. **Inspect** the plan in your code, in an approval step, or with the agent. It is plain JSON and contains no credentials.
3. **Commit** checks that the plan was not altered and that the item has not changed, writes, and returns a receipt.

If the connection drops after a write, nobody knows whether it arrived, and a queue or a second worker may run the job again. To make such retries safe, give the commit a key that comes from the event, not from the agent run:

```ts
const plan = await work.prepareComment("123", { body: "Deployed to production." });
await work.commit(plan, { idempotencyKey: "deploy:481:comment" });
```

As long as the key store remembers the key, the same key with the same content returns the receipt instead of posting again, and the same key with different content fails. The default store forgets everything when the process ends.

Without a key, `work.prepareComment(id, input, { checkDuplicates: true })` reads the newest comments and warns when one has the same text. The command line and the MCP server always check this.

| Error | Meaning |
| --- | --- |
| `WorkConflictError` | The item changed, or the key belongs to a different write. Prepare again. |
| `WorkInFlightError` | Another worker is using this key right now. |
| `WorkAmbiguousCommitError` | The write may have reached the provider. Check before you try again. |

A refusal, for example for missing permissions or an unknown label, arrives as its own error and leaves the key free. For a comment with an unknown outcome, `work.reconcileComment(plan, { idempotencyKey })` looks for it. It counts as sent only when your own account posted exactly this text and it is certain that this happened after the plan was made. For that, prepare the plan with `checkDuplicates`. Otherwise you get the comments in question and decide. The command line and the MCP server do that by themselves.

[All errors](https://work-sdk.vercel.app/docs/reference/errors)

### What it does not do

- For GitHub, GitLab, Linear, and Jira a very small window remains between the check and the write. Only Azure DevOps updates are atomic.
- Without an idempotency key, the library recognizes a repeated comment only with `checkDuplicates`. That check covers about the last 100 comments, and two processes that check at the same moment both see nothing.
- The default key store belongs to one client in one process. Pass the same `idempotencyStore` to several clients. For several processes on one machine, use `FileIdempotencyStore` from `work-sdk/file-store`. Several machines or serverless functions need [a shared store with an atomic claim](https://github.com/arturict/work-sdk/blob/main/docs/idempotency.md).
- It covers issues and comments, not the complete API of a provider. If you only read data or need features of one provider, its own SDK is the better choice.

## More

- [Getting started](https://work-sdk.vercel.app/docs/getting-started), [example apps](https://work-sdk.vercel.app/docs/examples), and [client reference](https://work-sdk.vercel.app/docs/reference/client)
- [The safe-write protocol in detail](https://work-sdk.vercel.app/docs/concepts/safe-writes)
- [Build an agent tool with the library](https://work-sdk.vercel.app/docs/guides/agents) and [test it without a provider](https://work-sdk.vercel.app/docs/guides/testing)
- [Contributing](https://github.com/arturict/work-sdk/blob/main/CONTRIBUTING.md), [security policy](https://github.com/arturict/work-sdk/blob/main/SECURITY.md), and [questions](https://github.com/arturict/work-sdk/discussions)

Work SDK needs Node.js 20 or newer and has no runtime dependencies. CI runs the SDK unit tests, package smoke test and example tests on Linux, Windows and macOS with Node.js 24. MIT licensed.
