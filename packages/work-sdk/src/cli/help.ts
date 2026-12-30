export const HELP = `work-sdk: read and safely write GitHub, GitLab, Linear, Jira, and Azure DevOps issues

Usage: work-sdk <command> [options]

  list                 List items
  get <id>             Show one item
  comments <id>        Show the comments of an item, newest first
  create               Create an item
  update <id>          Change fields of an item
  comment <id>         Add a comment
  doctor               Check the configuration and the credentials
  mcp                  Serve the same operations to an agent over stdio (MCP)

Try it without an account:
  work-sdk list --demo
  work-sdk update DEMO-1 --state completed --demo

Writes print a field-level diff first and change nothing until you confirm at the
prompt or pass --yes. To apply exactly what a preview showed, add the
--expect-plan value it printed; anything else is refused.

list      --state <s,...>  backlog, unstarted, started, completed, canceled, open, closed
          --assignee <id>  --label <name>...  --query <text>  --project <id>
          --limit <1-100>  --cursor <cursor>
comments  --limit <1-100>  --cursor <cursor>
create    --title <text>  --description <text> | --description-file <path|->
          --kind <kind>  --state <s>  --priority <p>  --label <name>...
          --assignee <id>...  --project <id>  --parent <id>
update    the same fields except --kind and --project. --label and --assignee
          replace the whole set. Empty a field with --clear-description,
          --clear-labels, --clear-assignees, or --clear-parent
          --add-label <name>...  --remove-label <name>...  keep the other labels
comment   --body <text> | --body-file <path|->
          Warns when a recent comment has the same text
mcp       --read-only        Offer only the reading tools

Writes    -y, --yes                Apply without a prompt
          --dry-run                Only show the diff
          --expect-plan <code>     Fail unless this is the previewed change
          --expect-revision <rev>  Fail if the item is no longer at this revision;
                                   checks nothing about the new content
          --accept-warnings        Apply despite the warnings, for example although
                                   the same comment already exists
          --idempotency-key <key>  Never apply the same key twice on this machine
          --retry-unknown          Send again although an earlier run with this key may
                                   have arrived. Look at the item first

Global    --provider <name>  github, gitlab, linear, jira, azure-devops
          --demo             Use sample data in memory
          --json             Print one JSON document
          --timeout <sec>    Limit per provider call (default 30)
          -h, --help         -v, --version

Configuration comes from environment variables; \`work-sdk doctor\` lists them.
WORK_SDK_READ_ONLY=1 disables every write.

Exit codes: 0 done, 1 failed, 2 wrong usage or configuration, 3 not confirmed and
nothing written, 4 conflict and nothing written, 5 outcome unknown, check before retrying`;
