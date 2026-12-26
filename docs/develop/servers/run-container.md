# The run container

A delegated run's omp runs in one container of the image built from `deploy/runner/Dockerfile`. The runner stays outside: it prepares the run's files, starts the container and drives omp over the container's stdin and stdout (`runner/rpc.mjs`). This page is what the runner and the image agree on. `deploy/runner/matrix/matrix.mjs` starts containers of this shape and measures them.

`runner/run.mjs` (`startRun`) starts omp as a process of the machine today. It has no way yet to start it in a container, which the runner has to add.

## Image

A release publishes it for amd64 and arm64 as `vera-runner` (the default target) and `vera-runner-chrome`, each pinned by digest in the release manifest (docs/self-host/install.md), with build provenance. An installation records the two references and never pulls them: a paired machine does, with its own registry login where the registry is private.

| | |
| --- | --- |
| Targets | the default one, and `chrome` (the same with Debian's Chromium at `CHROME_BIN`, to run with `--no-sandbox`: the container is the sandbox) |
| omp | `/opt/vera/omp/omp`, read-only; `startRun`'s `binary` |
| Gate | `/opt/vera/gate.mjs`, read-only; `startRun`'s `gate` |
| User | `node`, uid and gid 1000 |
| Holds | Node, pnpm, git, a compiler toolchain, Python, rootless Podman with `vera-nested`, `vera-lease`, `docker-credential-vera-lease` |
| Holds no | secret, nothing of the installation, none of the runner's code |

## Mounts

The runner mounts its directories **at the same path inside as outside**: the arguments and the environment `launchSpec` builds name them, and the gate judges paths by them.

| Mount | Why |
| --- | --- |
| the run's directory (`runDir`), read-write | omp's home, `models.yml` (holds the model key), overlay, sessions and the empty directory it starts in; a resumed run mounts the same one |
| the card's checkout, read-write | a clone of its own, not a linked worktree: a worktree's git directory is the repository's, which the run would then write |
| natives directory, read-write | where omp unpacks its native addon (166 MB), shared by a machine's runs (`PI_NATIVES_DIR`) |
| caches, as a volume | package stores, through `npm_config_store_dir` and `npm_config_cache` |
| tmpfs `/tmp`, `/var/tmp`, `/home/node` | the root file system is read-only; all three are mounted `exec` |
| nested only: a volume at `/home/node/.local/share/containers` | the layers of nested containers |

The run can write its checkout's `.git`. After a run has started, the runner must not run git in that checkout on the machine with its hooks or configuration: both are the run's to write. It reads results through `git -c core.hooksPath=/dev/null -c core.fsmonitor=false` in a container, or from what the run pushed.

No socket of the host's container engine is mounted, and no directory of the machine beside the ones above.

## Flags

Both postures: `--rm -i --user 1000:1000 --read-only --pids-limit 8192 --shm-size 1g`, a memory limit (`--memory`), and no `--privileged`.

| Posture | For | Adds |
| --- | --- | --- |
| strict (the default) | every repository that starts no container | `--cap-drop ALL --security-opt no-new-privileges`, Docker's seccomp profile |
| nested | a repository whose tests start containers | default capabilities, `--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined --device /dev/fuse --device /dev/net/tun` |

In the nested posture a command that needs a container engine runs as `vera-nested <command>`: it starts a rootless Podman for that command and sets `DOCKER_HOST` to its Docker-compatible socket. Nested containers have no resource limits of their own and share the run's. `systempaths=unconfined` is for Podman's network, which writes the settings of its own network namespace under `/proc/sys`. Nested ids come from `/etc/subuid`, which names `node`: the run's user is uid 1000 in this posture.

## Network

The run reaches the model endpoint of its `models.yml`, its MCP servers (the machine relay), the lease channel and what the repository needs (package registries, the git host). It is on a network of its own, with no published port, and not on one of the installation's. A per-run egress proxy does not exist yet.

## Environment

The command is `spec.command` with `spec.args`, the working directory `spec.cwd` and the environment `spec.env` of `launchSpec`: nothing of the runner's own environment is passed. `spec.env` already holds `HOME`, `PATH`, the quiet set, `PI_NATIVES_DIR` and the gate's policy. The runner adds, through `env`:

| Variable | For |
| --- | --- |
| `VERA_RUN_CHANNEL`, `VERA_RUN_KEY` | `vera-lease`: the address of the run's lease channel and the run's own key for it |
| `npm_config_store_dir`, `npm_config_cache` | the cache volume |

Model keys are not variables: they go through `startRun`'s `modelKeys`, into `models.yml`. Other keys are leased when they are used. For git over HTTPS the runner configures `credential.helper` in the checkout as `!vera-lease git-credential --host <host> <key>`, where `<host>` is the host as git names it, with the port when it is not 443.

## Processes

`startRun` starts omp several times: before the run it asks it what it would run with (`omp config list`, in an empty directory and in a mirror of the checkout under `TMPDIR`), then it starts the run itself. In a container every one of them runs in the image with the same mounts and environment, so `TMPDIR` points inside `runDir`.

Ending a run is closing omp's stdin (`client.close()`); the runner then removes the container if it is still there, by the name it gave it.
