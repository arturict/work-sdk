---
"work-sdk": minor
---

Say more precisely what went wrong, after a test against a real GitHub repository.

- A refused request (400 or 422) names the reason of the provider in its message, for example `Validation Failed; assignees invalid`.
- A deleted item (410) is a `WorkNotFoundError` instead of a general `WorkError`.
- The message of a conflict is a sentence. The two revisions are in `details`.
- The command line and the MCP server give fitting advice when a key belongs to other content, and after a new item with an unknown outcome.
- MCP: the agent is told to finish one plan before it prepares the next one for the same item, and that a comment sent today may have been deleted since.
