---
"work-sdk": minor
---

Add `work-sdk/webhooks`: verify webhooks from GitHub, GitLab, Linear, Jira Cloud, and Azure DevOps and read issue and comment events in one typed shape.

- `receiveWebhook` verifies and normalizes, `verifyWebhook` only verifies, and `parseUnverifiedWebhook` only normalizes.
- Signatures and shared credentials are compared in constant time. Linear requests and GitLab requests with a signing token are also rejected when their signed timestamp is too old.
- `event.verification` states what was proven. Azure DevOps and the GitLab secret token sign nothing, and GitHub and Jira do not sign a time.
- An empty secret is a configuration error and never accepts a request.
