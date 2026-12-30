---
"work-sdk": minor
---

Read comments, and recognize a comment that is already there.

- `work.listComments(id, { limit, cursor })` returns comments newest first for all five providers. `capabilities.listComments` is new, and custom adapters without the method keep working.
- `prepareComment(id, input, { checkDuplicates: true })` compares the text with about the last 100 comments. A match appears in `change.duplicates` and as the warning `possible_duplicate`, which `commit` only accepts with `acceptWarnings: true`.
- Command line: `work-sdk comments <id>`. `work-sdk comment` stops with exit code 3 when the same comment exists.
- MCP: the tool `list_comments`. `prepare_comment` returns the existing comment instead of a plan.
- The memory adapter stores comments under the id of the item, also when they were added by its identifier.
