# What Vera does

Vera is an AI assistant for a person or a small team, in a chat on the web or on your phone. It remembers what matters, it can run scripts on files and drive a browser for you, and an action set to ask waits for your approval.

- **Agents.** An installation has one or more agents, listed in the chat's picker, each with its own prompt, its own picture and its own tools, and nothing else. An agent for one identity (your mail, a client's tracker) cannot reach another identity's tools, because they are never mounted on it.
- **Memory.** Each person has a long-term archive (Hindsight, self-hosted), and the installation has one for the group. Every agent reaches memory through one gate that binds it to its person's archive, so nobody holds the memory key. A write to the group's archive shows an approval card first.
- **A sandbox.** An agent has a file area of its own and can run a script in a container that is thrown away after each call, with the keys you granted that call and no more. It runs files and scripts, never repository changes: those are done with your own tools. A broad question gets a researched answer from the web.
- **A browser, with approvals.** An agent can drive a real Chrome in a container that reaches only the hosts you list. A risky step, such as paying, sending or deleting, asks you in the chat first, and a password is typed into a page by the guard, never read by the model.
- **A secrets broker.** A key your machines need (an API key, a whole `.env`) is stored sealed on the server and handed only to a machine you named, for the person you named, with every read audited.
- **Approvals.** An action set to ask (often sending a mail, posting a message, deleting) pauses outside the model until you say yes. Which tools ask is set in the tenant's file, and a tenant can make every tool it has not classified ask too.
- **The guide.** These pages are inside Vera: press your name at the bottom of the sidebar, then **Guide**, and search them. A **?** beside a page, a Settings section or a card opens the page about it over what you are doing; Escape or back closes it. You can also just ask in the chat how something is done: under the answer, **From the guide** opens the page it was read from.
- **Settings.** Models and accounts, connectors, agents, people and roles, backups and updates are changed from the Settings area, with a history you can undo and an audit trail.

The part you see, the chat, is a fork of [LibreChat](https://github.com/danny-avila/LibreChat).
