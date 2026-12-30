---
"work-sdk": minor
---

Add and remove single labels without replacing the whole set.

- `prepareUpdate(id, { addLabels, removeLabels })` works with all five providers. The diff shows the complete set before and after. GitLab, Jira, and Linear receive only the difference; GitHub and Azure DevOps receive the complete set, calculated from the item read immediately before the write.
- Command line: `work-sdk update <id> --add-label <name> --remove-label <name>`.
- MCP: `add_labels` and `remove_labels` in `prepare_update`.
- `capabilities.labelChanges` is new and optional. Custom adapters without it receive the complete set in `labels`, as before.
