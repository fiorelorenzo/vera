# vera-next

Working name. An app where people and their agents work together: every job is a coding or assistant session that runs on your computer, on a server or in the cloud, and can be followed from anywhere.

Nothing here is a product yet. The design is decided and the risky parts are being tried one at a time, in `spikes/`. The Rust and web applications start once the spikes have answered.

|Trial|Question|Answer|
|---|---|---|
|[`spikes/01-drive-omp`](spikes/01-drive-omp/README.md)|Can our program drive [omp](https://github.com/can1357/oh-my-pi) through everything a job needs, and can jobs talk to each other?|Yes, with a small extension of ours in every session|
|[`spikes/02-move-a-job`](spikes/02-move-a-job/README.md)|Can a job change computer while it works, with nothing lost and nothing done twice?|Yes between two containers. Two real computers and the subscriptions are still to try|

No license has been chosen yet, so for now all rights are reserved. `third_party/` keeps its own licenses.
