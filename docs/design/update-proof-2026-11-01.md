# The update proof, 2026-11-01 (LOR-779)

`deploy/install/update-proof.sh` (`docs/install.md`, "Proof of the update") builds three releases of this checkout, publishes them to a registry inside a Docker-in-Docker host, installs the
first with `install.sh --release` (by digest), and runs `version --check`, an update started from the Settings service, an update to a release that fails its check, and `rollback`.
The head's base image was built from this tree with `node deploy/fork/base-image.mjs --ensure`. Everything below was observed in the runs named; the full log of the last one is the one quoted.

## Last runs (final code)

Full proof, 30 minutes, every step `PASS`:

- `version`: the CLI and Settings both show `0.1.0` running and `0.1.1` available.
- `update` to `0.1.1` from Settings: the request loop made 11823 requests in 1221 s with 0 failed (slowest 58 ms). A chat answer of 229 s was started 8 s before the door moved
  (`00:58:36` to `01:02:25`, the door at `00:58:44`) and reached its end. The stub agent's assignment ran through the update and ended `finished`; the update log says
  `1 coding agent run(s) are working: the agent service is replaced when they end` and replaced `reap`, `dispatch` and `docker-guard-agents` after it ended. All 13 containers (the head included) carry the `0.1.1` label.
  The conversation made before the update is intact (2 messages).
- `0.1.2`, whose `routine-notify` exits at start: `doctor` failed three times (`unit assistant-routine-notify: fail (container is restarting)`), the installation went back to `0.1.1` by itself
  (`status.json` says `rolled-back`), the loop made 1659 requests in 172 s with 0 failed, the next head's container is gone, all containers are on `0.1.1`, the conversation is intact.
- `rollback`: back to `0.1.0` (39 s), the loop made 338 requests in 35 s with 0 failed, all 13 containers carry `0.1.0`.

`--legacy --only version,update` (the head answers on 3080 itself, the update puts the door up), 26 minutes: `PASS`. The one gap was 9 failed requests over 0.8 s (`ECONNREFUSED` on `/health`), then 11752 requests in total;
the stub agent finished, every container is on `0.1.1`, the conversation is intact. This run does not stream a slow answer: the head that answers stops to give up its port, which ends an answer it is streaming.

## What the runs found and what was changed

1. The stub agent exited with code 1 one second after it started. Cause: the proof copied `fake-agent.fixture.mjs` with mode `0700` (as in the repository) into the worker image as root, and the worker runs as user 1000,
   so the module could not be read. The `COPY` now sets `--chmod=0644` (the stub, not the product).
2. After an update that ended `done`, no service had been replaced (13 containers on `0.1.0`). Cause: the CLI reads `install.env` into its own environment once at start; the updater process therefore held the old
   release's `ASSISTANT_SERVICES_IMAGE`/`ASSISTANT_WORKER_IMAGE`, and an environment variable outranks `compose.env`, so every `docker compose up` it ran left the services on the old images. These variables are now dropped from the
   environment of the processes that run compose (`COMPOSE_OWNED`, with the database settings).
3. The broken release first broke `websearch`, which made the agent sync fail (it asks each server for its tools) before `doctor` ran: it was taken out by itself, but not by its check. The proof now breaks `routine-notify`, which the sync does not ask.
4. `rollback` after the failed `0.1.2` went from `0.1.1` to `0.1.1`: the failed update's snapshot had replaced `previous/`. An update that is undone now puts `previous/` back as it was (or removes it when no earlier update had stayed). Unit test in `update/run.test.mjs`.
5. On an installation with no door, `doctor` failed for every server on the first update: it reads the environment inside the `api` container, which is stopped while the door takes its port. It reads the next head (`api-next`) while one runs.
   The updater's log line for a failed `doctor` now names the lines that failed instead of the last four lines of the report.

## What is not covered

- A failed first update of a legacy installation was not exercised in the proof. In the proof, the "before the door" layout is made by editing `compose.env` of a release that has the door, so the recovery (which renders
  the previous release's files) would put the door back; the recovery of a real pre-door release is covered by `run.test.mjs` only.
- A 10-minute head image build under load is most of the update's time: the update step is 20 minutes end to end here, of which about 3 are the head image build, and the rest the stub agent that works for 20 minutes.
