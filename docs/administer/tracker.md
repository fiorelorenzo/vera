<!-- reference: English only -->

# Trackers: one server per workspace

An agent that reads or writes tickets mounts a tracker server. The rule that matters is the name:
**the server name is the WORKSPACE, not the client directory that holds the key**, because the
model reads the tool name.

## One server per Linear workspace

The same remote endpoint serves every Linear workspace; what differs is the bearer. That is the
whole hazard: the keys are indistinguishable by shape (`lin_api_...`) and the wrong one
authenticates perfectly while writing into the wrong client's tracker. So a tenant with three
workspaces has three servers (`linear-main`, `linear-studio`, `linear-client`), each with its
own credential ref, and each mounted only on the agent that belongs to that workspace.

Loading all of a tracker's tools eagerly costs about 50,000 tokens of schema per workspace, so an agent lists only the two or three reads it needs as `eager` and everything else goes through `tool_search`.

Adding a workspace is one server entry in the tenant file with its own credential reference, mounted on the agents that belong to it. A workspace with no credential yet is simply not mounted. `veractl doctor` checks each one with a real call (`ListTeams`) and the key it carries. Linear renamed its tools (`list_issues` is `ListIssues`, `get_issue` is `RetrieveEntities`): a rule that asks follows a name that only changed case (`docs/develop/write-approval-gate.md`, "When a connector changes its tools"), and an `eager` name written the former way (`list_issues`) still loads `ListIssues` where the agent has room for it. A name with no twin, a `keep` and a healthcheck are for the tenant file to update.

When two trackers share a ticket prefix on purpose (an internal one and a product one), a bare
`ACME-42` is ambiguous: the agent's prompt must say that every reference names which tracker it
means.

## A product tracker read by non-technical stakeholders (Jira)

The official Atlassian Rovo MCP server, `https://mcp.atlassian.com/v2/mcp`. Unauthenticated it
401s naming `.well-known/oauth-protected-resource/v2/mcp`, and
`.well-known/oauth-authorization-server` advertises a `registration_endpoint`, i.e. Dynamic
Client Registration: no client id, no client secret, no API token to place. See
`docs/administer/per-user-server.md` for what that means for the tenant file. Three choices are
specific to this server:

- **No `?tools=all` on the URL.** The server does its own progressive disclosure, a small primary
  tool set with the rest discoverable on demand, and that flag flattens the whole catalogue into
  one paginated list, undoing exactly what `defer_loading` does by hand for every other server.
- **`oauth.scope` pinned**, not left to Atlassian's default: an unscoped DCR registration asks for
  every product the Rovo client can touch (Jira, Confluence, Bitbucket, Compass, ...), which is
  the client's whole surface. Ask for `read_jira`, `write_jira`, `search_jira` only, leave
  `delete_jira`/`manage_jira` off (they need a workspace admin), keep `offline_access` for the
  refresh token, and keep the identity scopes `read:me`, `read:account`, `email`.
- **The scope is the braces, the deny list is the belt.** The granted scope already omits
  `delete_jira`/`manage_jira`, so listing `executeDestructive_mcp_<server>` in the write-approval
  gate's `deny` (`docs/develop/write-approval-gate.md`) is a second line, not the only thing stopping it.

## Comments a person will read

A comment, reply, mention or reaction that a person will read is better written in the tracker's
own UI through a browser mount (`docs/develop/servers/browser-profile.md`) than through the MCP server,
when that server cannot reply to a specific comment, its `@` mentions do not reliably become
mention nodes (the person is not notified), or an add-comment call can return an id for a comment
that never appeared. The server then stays for reads and transitions. The rule belongs in the
agent's prompt, which every agent renders, so it needs no tool-level gate.
