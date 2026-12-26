# Security policy

## Reporting a vulnerability

Please report it privately, not in a public issue, a discussion or a pull request.

Use GitHub's private vulnerability reporting: open the **Security** tab of this repository, choose **Advisories**, then **Report a vulnerability**. Only the maintainers see the report. If that option is not offered, open a public issue that says only that you need a private channel for a security report, with no details, and a maintainer will arrange one.

A useful report says what you found, the version or commit it applies to, the steps or a proof of concept that reproduce it, and what an attacker gains. Test only on an installation of your own, never on someone else's.

This is a project kept by a very small team. We read every report, answer it as soon as we can, and tell you what we decided. We ask you to keep the details private until a fix is released, and we credit you in the advisory if you want that. There is no bounty.

## Supported versions

Only the newest release, and `main`, get fixes. Update with `install.sh update` ([docs/operate/running.md](docs/operate/running.md), "Updating, rolling back and the version").

## What is in scope

Vera's security claims are written down, and a way around any of them is a vulnerability. The claims, with the documents that state them:

- **Approvals.** A write tool pauses outside the model until a person approves it, and a model, a page it reads or a tool result cannot approve its own action. A gate that a worker or the chat voice can answer for itself, or one that fails open when a service is unreachable, is a bug. ([docs/develop/write-approval-gate.md](docs/develop/write-approval-gate.md), and "A worker can ask back" in [AGENTS.md](AGENTS.md))
- **The browser gate.** A voice's browser asks in the chat before it changes anything on a page, and a password or other secret a person types is put into the page by the guard and never returned to the model, to a screenshot or to a log. A page, a popup or a frame that gets the model to read a secret or to confirm its own action is in scope. The browser's container reaches only the hosts the installation allows. ([docs/develop/servers/browser.md](docs/develop/servers/browser.md), "The threat model is the model", and [docs/develop/servers/browser-container.md](docs/develop/servers/browser-container.md))
- **The secrets broker.** A stored key is returned only to a machine and a person it was granted to, every read is audited, and a value is never in a log, an argument or a backup in the clear. The installation's own credentials are never handed to a machine. ([docs/develop/servers/settings.md](docs/develop/servers/settings.md), "Machine keys" and "The audit trail")
- **The memory gate.** Every agent reaches memory through the gate, the gate binds the caller to one person's archive, and no agent holds the memory key. One person's agents reading another person's archive, or an agent writing to the group's archive without the approval card, is a vulnerability. ([docs/develop/servers/hindsight.md](docs/develop/servers/hindsight.md), "The memory gate")
- **Isolation of identities and of coding agents.** A voice reaches only the tools mounted on it, a person reaches only their own connectors, accounts and browsers, and a coding agent runs in a container that has no address of the host and only the sockets it is given. An escape from any of these is in scope. ([docs/administer/multi-user.md](docs/administer/multi-user.md))
- **The installation itself.** The installer, the Settings service, the update and restore paths, the proxy's defaults, and anything that exposes a service, a credential or a backup to someone who should not have it.

## What is not in scope

- **Accepted risks the documents already state.** For example, that every agent of a person reads that person's whole archive and can be fooled by text it reads into repeating it ([docs/develop/servers/hindsight.md](docs/develop/servers/hindsight.md), "Every agent of a person reads all of it"), and that a process running as the same user as a service can read what that user can. A way to widen one of these is in scope; the risk as written is not.
- **Vulnerabilities in LibreChat that the fork did not introduce.** Report those to [LibreChat](https://github.com/danny-avila/LibreChat). If a fix needs a change in `apps/librechat`, or the fork's own change caused it, report it here.
- **Third-party software we run but do not maintain**, such as Hindsight, Chrome, Caddy, MongoDB and the model providers. Report those to their projects. We will update our pins when they fix something.
- **Mistakes in a deployment**: a weak password, a published port you added, a key you pasted into a chat, an administrator who approves everything.
- Denial of service by volume, social engineering of a maintainer or a user, physical access to the machine, and findings of an automated scanner with no demonstrated impact.
- Behavior of a model: a wrong, rude or unsafe answer is a bug to report as one in public, unless it gets around a claim listed above.

## Disclosure

When a fix is ready we publish a GitHub security advisory and a release that contains it, and the advisory says which versions are affected. If a report is not a vulnerability we say why, and you are free to discuss it in public.
