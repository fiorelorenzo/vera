# Develop

Start with [AGENTS.md](../../AGENTS.md) (what the repository is, its layout, the rules) and [CONTRIBUTING.md](../../CONTRIBUTING.md), then [the architecture](architecture.md).

## The whole

- [Architecture](architecture.md)
- [Decisions](decisions.md)
- [Evals: what a page reading must still answer](evals-browser-reading.md)
- [Evals: the model double](evals-model-double.md)
- [Evals: questions about how Vera works](evals-guide.md)
- [Evals: replaying past plans](evals-planning-replay.md)
- [The LibreChat fork](fork.md)
- [The signed identity](identity.md)
- [A tenant's settings: what is read at start, and what is read live](tenant-settings.md)
- [Italian locale: contribution path and the duplicated files](i18n.md)
- [Outside doors: who may enter, and what each door refuses](outside-doors.md)
- [The overlay image: brand and config on top of the fork's code](overlay.md)
- [Pins](pins.md)
- [Structured result cards in the chat](result-cards.md)
- [Where untrusted code and browsers run](runtime.md)
- [The runtime interface on Azure sandboxes and on a plain VM](runtime-azure.md)
- [Scheduled chats](scheduling.md)
- [Every secret the render writes in clear](secrets-in-clear.md)
- [Skills](skills.md)
- [Usage: the spend ledger, the usage API and the limit windows](usage.md)
- [The write-action approval gate](write-approval-gate.md)

## The head

What the fork draws and decides.

- [The approval ledger](head/approval-ledger.md)
- [Approvals in the head](head/approvals.md)
- [The artifacts page](head/artifacts.md)
- [The browser card and panel](head/browser.md)
- [Vera Code's queue in the head](head/code-queue.md)
- [The Files page](head/files.md)
- [The guide inside the head](head/guide-in-head.md)
- [Language in the head](head/language.md)
- [Machines](head/machines.md)
- [MCP calls from the head](head/mcp-calls.md)
- [The memory page](head/memory.md)
- [The start of a chat](head/new-chat.md)
- [The message channel and notifications](head/notifications.md)
- [The Settings area](head/settings.md)
- [Files and images from tools](head/tool-files.md)
- [People, roles and identity in the head](head/users-and-roles.md)

## The services and servers

One page per part of an installation: where it runs, what it is given, how to check it.

- [Artifacts](servers/artifacts.md)
- [The browser container](servers/browser-container.md)
- [A browser mount per Chrome profile](servers/browser-profile.md)
- [Browser](servers/browser.md)
- [Reading a project's code](servers/code-access.md)
- [The code reader](servers/code-reader.md)
- [Vera Code](servers/code.md)
- [The desktop container](servers/desktop-container.md)
- [File storage: S3 and Azure Blob](servers/file-storage.md)
- [The connect service](servers/connect.md)
- [Google Workspace (gws)](servers/gws.md)
- [A voice's screen handoff](servers/handoff.md)
- [Memory: Hindsight and the memory gate](servers/hindsight.md)
- [Linear agent sessions: what was measured](servers/linear-agent-sessions.md)
- [OpenWA (WhatsApp)](servers/openwa.md)
- [Pages](servers/pages.md)
- [Plans](servers/planning.md)
- [Projects](servers/projects.md)
- [The run container](servers/run-container.md)
- [The secrets broker](servers/secrets-broker.md)
- [Settings service](servers/settings.md)
- [Telegram](servers/telegram.md)
- [Watch](servers/watch.md)
- [Web search and page reading](servers/websearch.md)
- [Workspace: files per person, code in a per-call sandbox](servers/workspace.md)

## Working in this repository

- [Opening a pull request in this repository](agents/pr-creation.md)
