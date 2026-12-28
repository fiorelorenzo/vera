# Connectors

A connector is a service Vera can use: mail, a tracker, a database. Open **Settings**, then **Installation connections**.

## Add one

1. Press **Add a connector**.
2. Pick it from the list, or give the address of your own.
3. Fill in what it asks, press **Test the connection**, and pick the agents that use it.
4. Finish the steps.

## Two kinds

- **The installation's connectors** are shared. Where a connector signs in per person, each one signs in from their own **Connections**.
- A person's own connectors are theirs alone. Who may connect which kind is set in [People and roles](people-and-roles.md), under **What people may connect**. A service added by its address, or a database, takes a connector permission of the role.

Actions set to ask wait for a yes in the chat. When a connector changes its actions, the new ones ask until someone looks at them.

Removing a connector deletes it from the agents.

## When a service is down

A connector somebody else runs may stop answering for a while. Vera goes on as before: an update, a restart or a change of settings is not held up, and each agent keeps the tools it had of that service. The connector's row says **Does not answer since** with the date. Once it answers again Vera reads its tools by herself, within a few minutes where Settings is on. A scheduled run goes on without it, unless the schedule is about that service. A key the service refuses is not this case: the row then says **Refuses our key**, and you save a new one.

You cannot add a new connector while its service does not answer.
