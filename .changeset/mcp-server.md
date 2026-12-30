---
"work-sdk": minor
---

Add an MCP server: `npx work-sdk mcp` serves `list`, `get`, `prepare_create`, `prepare_update`, `prepare_comment`, and `commit` over stdio.

- The prepare tools return the field-level diff and a plan and write nothing. `commit` accepts only a plan prepared in the same session, together with its summary, so the approval prompt of the host shows what is about to be written.
- An update is refused when the item changed after the agent last read it, or after the plan was prepared.
- The same comment or new item is not sent twice in one session, and an unknown outcome blocks a repetition.
- `--read-only` offers only `list` and `get`. Fields the configured provider cannot represent are not offered at all.
- The library itself still has no runtime dependencies. The official MCP SDK is bundled into the command only.
