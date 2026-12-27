# Where untrusted code and browsers run

File runs, project checks, browsers, card runs and desktops are containers today. Their callers hold a **runtime**, not an engine: `runner/runtime.mjs` is the interface, and each use has a Docker adapter. It lives in `runner/` because the runner imports nothing from `src/` and runs on a person's machine, while the installation already reads `runner/` and carries it in its services image.

## The uses

| | File run | Project check | Browser | Card run | Desktop (experimental) |
| -- | -- | -- | -- | -- | -- |
| Started by | the workspace service | the workspace service | the broker, the CLI, a cookie import | the runner on a paired machine | the workspace service |
| Daemon reached through | the sandbox guard, Engine API | the sandbox guard, Engine API | the browser or settings guard, `docker` CLI | the machine's own `docker` or `podman` CLI | the sandbox guard, Engine API |
| Adapter | `sandboxRuntime` | `sandboxRuntime` | `browserRuntime` | `engineRuntime` | `desktopRuntime` |
| Image | the sandbox image | the sandbox image | the browser image | the run image the job names | the desktop image |
| Lifetime | one call | one call | stays up; stopped when idle | one process of the run | stays up; closed when idle, or 8 hours after opening |
| User | `1000:1000` | `1000:1000` | the image's own | the runner's user | `1000:1000` |
| Memory, CPU, processes | the tenant's `workspace.jobs`, no swap, 1024 | the same | `containerBrowser` (2 GiB, 512, CPU if set), no swap; sidecar 256 MiB, 128 | 8 GiB or the project's, 8192 | the tenant's `desktop.memoryMb` (1536 MiB), no swap, 512, 2 CPUs |
| Root and temporary files | read-only, `/tmp` 512 MiB | read-only, `/tmp` 512 MiB | read-only, `/tmp` 256 MiB, shared memory 1 GiB | read-only, `/tmp`, `/var/tmp` and the home in memory | read-only, `/tmp` 256 MiB; a file at most 200 MiB |
| Privileges | none | none | none; gVisor if the tenant names it | none; the `nested` posture unconfines seccomp and adds two devices | none |
| Mounts | the voice's folder and home | one directory of its own | two volumes: profile and workspace | the run's directory and checkout (a check: a read-only checkout and its own directory), the addon read-only | two directories made for it alone: its documents and its front's socket |
| Way out | none, or the person's egress socket | none, or the registries' socket | the egress sidecar, to the profile's hosts | the engine's default network; git and the addon's unpacking none | none |
| Labels | `com.vera.sandbox` | and `.check` | `com.vera.browser`, `.tenant`, `.profile`, `.spec` | `vera.run`, `vera.owner` | `com.vera.desktop`, `.tenant`, `.person`, `.voice`, `.id` |
| Limits on time and output | the service: time, disk, log size | the same | the broker's idle stop | the runner: time and cost of the card, 30 minutes for a check | the service: idle, 8 hours, disk |
| After a crash | the next start of the service removes every labelled container and ends the run's keys | the same, with its directory | the broker's sweep finds it up and stops it after a full idle window | the next life of the runner removes by `vera.run`; `vera code` removes by `vera.owner` | the next start of the service removes every desktop of its tenant, container and directory |

The code reader starts no container: it runs `git` as a child process of its own (`src/shared/runtime/runtime.mjs`), which confines nothing and never runs a repository's code.

Outside the interface, because none of them runs untrusted code or a person's browser: the compose services started on request (the activator), the throwaway containers of "Back up now" and "Update now", `docker exec` into compose services (Telegram pairing, `veractl`), and the installation check's list of containers. `vera code` also copies the runner out of the run image (`create`, `cp`, `rm`, never started): it cannot use what it is fetching.

## The interface

An adapter is made with `defineRuntime(can, verbs)` and has `create`, `destroy` and the verbs of what `can` says, no others, so a caller asks instead of catching an error. A spec names whose the runtime is (`owner`: tenant, person or `null`, use) and is refused without it. `can.takes`, `can.limits` and `can.secrets` list the fields, limits and secrets an adapter takes: a spec with any other is refused, never silently cut. Outbound traffic is closed unless the spec opens it in one of the forms the adapter takes.

A caller reaches an instance without a port it chose or a directory it shares with it, so that the same caller works on a host that has neither: an adapter that `can.call` answers one HTTP request to what the instance serves to its caller alone (`call`), and one that `can.files` puts one new file among the instance's own documents and reads one back (`put`, `read`, each bounded, following no link) and says how much the instance has written (`used`). For a desktop the Docker adapter does the first on a Unix socket, which it connects to through a descriptor of the socket itself, and the second on the desktop's own directory. A file run's files still go in and out as directory mounts.

| Adapter | `job` | `attach` | `service` | `suspend` | `disks` | `sweep` | `call`, `files` | `port` | way out |
| -- | -- | -- | -- | -- | -- | -- | -- | -- | -- |
| `sandboxRuntime` (`src/services/workspace/docker-api.mjs`) | yes | | | | | yes | | | `proxy` |
| `browserRuntime` (`src/browsers/docker.mjs`) | | | yes | yes | yes | | | yes | `allow` |
| `engineRuntime` (`runner/container.mjs`) | | yes | | | | yes | | | `open` |
| `desktopRuntime` (`src/services/workspace/desktop-runtime.mjs`) | | | yes | | | yes | yes | | none |

The Docker adapters write the owner only where they already did: the tenant in a sandbox's name, tenant and profile on a browser's labels, tenant, person and voice on a desktop's name, labels and directory. A card run carries neither: the runner knows the Vera it is paired with, not the tenant or the person.

`src/shared/runtime/conformance.test.mjs` runs one suite (`runner/runtime-suite.fixture.mjs`) against every adapter with a fake engine, and against a real one where `VERA_TEST_SANDBOX_IMAGE`, `VERA_TEST_BROWSER_IMAGE`, `VERA_TEST_RUNNER_IMAGE` or `VERA_TEST_DESKTOP_IMAGE` names an image. A new adapter adds a harness there.

## Elsewhere

[What each function would be on Azure Container Apps Sandboxes and on a plain VM](runtime-azure.md), none of it built.
