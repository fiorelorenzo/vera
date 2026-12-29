# People and roles

Decide who can do what. Open **Settings**, then **People and roles**, under **Administration**. You need the permission to manage users.

## Add a person

1. Press **Add a person**.
2. Type **Email address**, pick the **Role**, then check the summary.
3. Press **Add and make a link** and send the link to them yourself (with company sign-in: **Add person**, then tell them to open the sign-in page). Where mail is set up, the link is also mailed.

It takes effect within a few seconds, with nothing restarted. Moving somebody to another role, or taking them out of one, restarts the assistant, which takes about three minutes and keeps answering meanwhile.

## Roles

- Press **Add a role** to make one. A role holds permissions, **Which agents**, **Which connectors** and **What they see in Vera**.
- Each person has one role. Anyone in none gets **Everyone else**.
- **Show the agent picker**: with it off, as it is by default, the role's people see no list of agents and every new chat starts on their default agent.

**Use a desktop** (experimental) lets the role's people have an agent work in LibreOffice on their files, when [Desktops](features.md) is on. Taking it from a role, or moving somebody out of it, closes their open desktop.

## Who makes agents

Everybody but a guest, and somebody who is only in a team, can make [agents of their own](../use/agents.md). Right after an update from a much older release they are not offered yet; the next update brings them. They make them on the **Agents** page. No permission and nothing under **What they see in Vera** decides it, and each agent is its person's alone: you cannot open it either. The older agent builder is closed, and **Where agents are made** is gone from Settings. What people had made with it keeps working where they already use it, and the Agents page offers each of them to bring theirs over. If `tenant.yaml` still says `access.agents`, Settings tells you to remove the line.

## Change or end access

On the person's row:

- **Change address**, **Reset password**, **Invite link**.
- **Remove access**: they are locked out the same day and their data is kept. To delete it, [erase the person](erasing-a-person.md).

**Guests from outside** lists people invited to read what was shared with them: end or extend them there.

## Somebody who already has an account of their own

A person who is only in a team has an account that is theirs, not yours. You can add their address to a role, but their row offers only the invite: it goes to their mailbox and you never see the link, so mail has to be set up (with company sign-in they join at their next sign-in). You cannot reset their password or change their address. They join signed in, or, if you had removed their access, from the link and then sign in as before. The page tells them that as members your administrators can end their access and reset their password. Somebody who is still in a team of their own first leaves it or hands it over.

## What people may connect

Under **What people may connect**, set for each kind of account **Who can connect it**: **Administrators only** (how a new installation starts), **Everybody**, or some roles. **Give everything to everybody** does it in one press. Administrators always can, and what is already connected stays. Some other permissions include a kind: adding connectors includes Google, WhatsApp, Telegram and the other services, using the browser includes a browser, and changing settings includes all of these. An installation made before these permissions keeps computers, Claude and ChatGPT plans and GitHub open to everybody until you first take one away. One kind is **A model API key of their own**: a person pays a provider of yours themselves, for their own chats only; you see that they have a key, never the key.
