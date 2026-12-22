---
"work-sdk": minor
---

Check every adapter against the current provider API documentation and fix what was outdated or wrong. The public API and error taxonomy stay compatible.

- Azure DevOps: `list` reads the documented `{ count, value }` batch response instead of failing on it, and skips items deleted between query and hydration. Tags match case-insensitively, and links point to the Azure DevOps Server host when no HTML link is returned.
- Jira: `list` without filters sends bounded JQL, which the search endpoint requires. Blank lines, mentions, emoji, and links survive description reads. The new optional `siteUrl` option provides correct issue links when `baseUrl` is the `api.atlassian.com` gateway.
- Linear: the `duplicate` state type maps to `canceled`, labels and states resolve in the team of the issue, missing issues raise `WorkNotFoundError`, and `retryAfterMs` honors `Retry-After` and the exhausted quota window.
- GitHub: requests to api.github.com use REST API version `2026-03-10`; other hosts keep `2022-11-28`. Issues closed as duplicates map to `canceled`, transferred issues are rejected instead of being written in another repository, a dropped issue type fails verification, and logins and labels match case-insensitively.
- GitLab: a comment whose quick actions were executed instead of stored is reported as a failure.
- Reordering labels or assignees no longer counts as a change in `prepareUpdate`.
- CommonJS: all entry points share one set of error classes, so `instanceof WorkError` and its subclasses work for errors thrown by adapters.
