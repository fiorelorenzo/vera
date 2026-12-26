# What Vera does

Vera is an AI assistant for a person or a small team, in a chat on the web or on your phone. It remembers what matters, it can run scripts on files and drive a browser for you, and what changes something outside the chat waits for your approval.

- **Voices.** An installation has one or more voices: agents in the chat's picker, each with its own prompt, its own picture and its own tools, and nothing else. A voice for one identity (your mail, a client's tracker) cannot reach another identity's tools, because they are never mounted on it.
- **Memory.** Each person has a long-term archive (Hindsight, self-hosted), and the installation has one for the group. Every agent reaches memory through one gate that binds it to its person's archive, so nobody holds the memory key. A write to the group's archive shows an approval card first.
- **A sandbox.** A voice has a file area of its own and can run a script in a container that is thrown away after each call, with the keys you granted that call and no more. It runs files and scripts, never repository changes: those are done with your own tools. A broad question gets a researched answer from the web.
- **A browser, with approvals.** A voice can drive a real Chrome in a container that reaches only the hosts you list. Anything that changes something on a page asks you in the chat first, and a password is typed into a page by the guard, never read by the model.
- **A secrets broker.** A key your machines need (an API key, a whole `.env`) is stored sealed on the server and handed only to a machine you named, for the person you named, with every read audited.
- **Approvals everywhere.** A write tool (send a mail, post a message, delete) pauses outside the model until you press approve. Which tools ask is set in the tenant's file, and a tenant can make every tool it has not classified ask too.
- **Settings in the head.** Models and accounts, connectors, voices, people and roles, backups and updates are changed from the Settings area, with a history you can undo and an audit trail.

The part you see, the chat, is a fork of [LibreChat](https://github.com/danny-avila/LibreChat).
