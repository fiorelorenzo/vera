# Traps of a self-hosted runner that shares its machine

Detail behind `skill://speeding-up-slow-ci`. A self-hosted runner runs as a user of the machine, on its
network, beside whatever else the machine runs, so what a job does lands on everything else.

**`postgres never became ready` in a local gate is a port already taken, and the taker is usually another
repository on the same machine.** A gate check that needs a throwaway database publishes it on the
conventional port so the same script can run in CI, which means every repository's copy wants the same port:
one repository's image check binds `127.0.0.1:5432`, and so does the Actions runner's own `services:`
postgres. Measured: three failed pushes in one session, once against another project's gate container
holding `0.0.0.0:5432`, and twice against the repository's own `push: main` CI, triggered by the merge one
step earlier and running on the self-hosted runner on the same machine. The message names neither the port
nor the holder, and the gate's `serial` lock does not help, because it is per repository and the collision is
cross-repository.

`ss -lntH 'sport = :5432'` plus `docker ps --format '{{.Names}} {{.Ports}}' | grep 5432` names the holder in
one line; a container called `<32 hex>_postgres16alpine_<hex>` is an Actions runner service, so the fix is to
wait for that run (`gh api "repos/<owner>/<repo>/actions/runs?branch=main&per_page=1" --jq
'.workflow_runs[0].status'`), not to kill anything. When landing a wave: merge, wait for the trunk run to
complete, then push the next branch. Pushing straight after a merge races the very CI that merge started.

**A `docker login` in a workflow on a self-hosted runner writes the machine user's own
docker config file (`config.json` under its `.docker` directory).** With `GITHUB_TOKEN` that entry is a `ghs_` token that dies with the job, and from
then on every pull from that registry on the machine answers `denied`, public images included. Measured: a
base-image build failed on `ghcr.io/astral-sh/uv` hours after a publish run had ended. Log in with a
temporary `DOCKER_CONFIG` the step removes, or end the job with an `if: always()` `docker logout`; to
diagnose, decode the entry's `auth` and look for the `ghs_` prefix.

**Two runners on one machine make every job concurrent with every other one**, of the same run too, so a step
that binds a fixed port or owns a fixed name needs a host lock around that step: `flock <lock-file> <cmd>`
with the lock file in a directory the runner's user owns. Use plain `flock`: util-linux 2.41 has no `-v`, and
a step written with it exits 64 before it runs anything. Give each runner its own `TMPDIR` in its `.env`, so
two suites do not share `os.tmpdir()` scratch.

**Locks do not serialise memory or CPU.** A mock e2e suite (47 minutes, all green on a quiet machine) took an
hour with 8 to 19 failures in unrelated specs, then hung to its timeout, while Docker-in-Docker proofs and a
live install update ran beside it. `##[error]Process completed with exit code 137` is the OOM killer, not a
failing test: one trunk went red that way while eight agents ran suites on the same machine. The cure is one
mutex for the whole machine: the workflow's heavy steps take the same `flock` that the local gate takes for a
`serial` check, since the runner service and every agent run as the same user. Keep that `flock` in the
workflow and never inside a script the gate also runs: the gate already holds the lock around the check, and
a second flock on the same file from a child process waits on a lock its own parent holds, forever.

A test that died with `SocketError: other side closed` twice and passed on a third attempt and three times
alone has no known cause yet; a lost `freePort()` port is only a suspect. Rerun on a quiet machine before
calling a red job a regression.

A single runner slot is still a queue. One repository's own PR run waited behind four runs from other
branches; `concurrency` only dedups within one group, never across branches. Either make the service
container ports per runner and register a second runner, or put the cheap PR gate on hosted minutes where the
plan allows and keep only the heavy trunk suite self-hosted.
