---
"work-sdk": minor
---

Bind every commit to the content that was reviewed, and refuse more unsafe writes before they reach the provider.

- `commit` and `prepareComment` copy their input at once. Changing a plan while it is being committed no longer changes what is written.
- GitLab: a comment or description with a line that starts with a quick action such as `/close` is refused before anything is sent. Until now it was reported after GitLab had run it.
- GitHub: an unknown state is refused before the issue is created.
- A successful answer without the expected fields is an error instead of a receipt with the id `"undefined"`.
- Command line: `--expect-plan` applies exactly the previewed content. Idempotency keys include the API host and ignore the casing of repository names.
- MCP: the summary for the approval prompt contains the new content, and an update needs a `get` of that item first.
- Configured credentials are removed from JSON output even when they contain characters that JSON escapes, and content that contains one is not sent.
- Webhooks: a malformed payload throws `WorkValidationError` instead of a native error.
