# vera-next

Working name. An app where people and their agents work together: every job is a coding or assistant session that runs on your computer, on a server or in the cloud, and can be followed from anywhere.

Nothing here is a product yet. The design is decided and the risky parts are being tried one at a time, in `spikes/`. The Rust and web applications start once the spikes have answered.

|Trial|Question|Answer|
|---|---|---|
|[`spikes/01-drive-omp`](spikes/01-drive-omp/README.md)|Can our program drive [omp](https://github.com/can1357/oh-my-pi) through everything a job needs, and can jobs talk to each other?|Yes, with a small extension of ours in every session|
|[`spikes/02-move-a-job`](spikes/02-move-a-job/README.md)|Can a job change computer while it works, with nothing lost and nothing done twice?|Yes between two containers. Two real computers and the subscriptions are still to try|
|[`spikes/03-assistant`](spikes/03-assistant/README.md)|Can omp be an everyday assistant, with none of its rules for coders left?|Yes, with one extension and settings of our own. Sonnet did ten requests out of ten|
|[`spikes/04-accounts`](spikes/04-accounts/README.md)|Is it cheap enough to write accounts, passkeys, invites and devices in Rust?|Yes. The server stays in Rust|
|[`spikes/05-memory`](spikes/05-memory/README.md)|Is our own Postgres enough for the memory, without a separate service?|Yes. It answered as well as Hindsight on a real memory. Things that change need a design of their own|
|[`spikes/06-slow-network`](spikes/06-slow-network/README.md)|Can the app feel immediate on a phone with a slow network that comes and goes?|Yes, in a browser of the size of a phone. A real phone is still to try|

Licensed under [AGPL-3.0](LICENSE). `third_party/` keeps its own licenses.
