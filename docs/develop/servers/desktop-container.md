# The desktop container

**EXPERIMENTAL.** The workspace service can open one (`features.desktop`), but nothing in Vera does yet: there is no route and no tool, and no release publishes the image.

A throwaway desktop for one app and one document: LibreOffice (Writer, Calc or Impress) on its own X display, the desktop controller of [NVIDIA NOCA](https://github.com/NVIDIA/NOCA) (Apache 2.0, installed from source at a pinned commit, its licence and notices in `/opt/noca`), and a front of our own on a Unix socket, which is the one way in. It has no network.

| Part | Where | Listens |
| --- | --- | --- |
| the front (`deploy/desktop-container/front.mjs`) | node | `/run/desktop/front.sock`, a directory its caller bound |
| the controller (NOCA's `computer_controller`) | python | `127.0.0.1:8000` of a container with no other interface, TLS, its own token |
| Xtigervnc, the session and accessibility buses, openbox, LibreOffice | | unix sockets in `/tmp` only; no VNC port |

`deploy/desktop-container/entrypoint.mjs` starts them all, waits until the controller sees LibreOffice's window and only then opens the front. When any of them exits, LibreOffice closed by its own menu included, the container ends with `desktop: <which> exited` on stderr. Closing the document (Ctrl+W, File > Close) ends it too, with `desktop: the document was closed` (`deploy/desktop-container/watch.py`); a dialog, a print preview, a second window of the document or saving it under another name does not. The controller's certificate and token are made at each start.

## Build

```sh
docker build -t vera-desktop:noca0.0.2 deploy/desktop-container
```

About 1.7 GB on disk (420 MB compressed). The pins are in the Dockerfile's header and `deploy/pins/manifest.json`; the Python dependencies are locked by hash (`requirements.lock`). Only amd64 has been built; every input also exists for arm64.

## Turn it on

```yaml
features:
  workspace: true
  desktop: true        # experimental
desktop:               # optional, these are the defaults
  memoryMb: 1536
  idleMinutes: 10
  atOnce: 1
```

and name the built image in `install.env`: `VERA_DESKTOP_IMAGE_REF=vera-desktop:noca0.0.2`, then `veractl up`. With the feature off, or no image named, no desktop opens and the guard refuses every call about one.

## Who opens one, and whose it is

The workspace service (`src/services/workspace/desktop.mjs`), through the runtime interface ([runtime.md](../runtime.md), adapter `desktop-runtime.mjs`) and the sandbox guard. No new service and no new guard.

- **One for each tenant, person and voice**, from the signed identity alone. Opening again while one is open answers that one; there is no id a caller can pass, so somebody else's desktop is as absent as none, with the same words.
- **New at every opening**: container, directory and bearer. Nothing of one is reused or kept, and there is no warm pool.
- **At once** at most `desktop.atOnce` in the installation (1). Whoever is one too many is told so, and nothing about whose are open.
- **Not below the memory floor** the browsers keep (`src/shared/host-memory.mjs`, about 1.5 GB of `MemAvailable`).

It ends when its owner closes it; after `idleMinutes` without a call of theirs (a call in progress counts, asking for its state does not); 8 hours after it opened, however busy; when it ends by itself (a closed document); when it has written more than it may; when the service stops; when its owner's access ends (the head tells the service, `POST /erase/access-ended`) or they are erased; and, for what a crash left, at the next start of the service (containers by label, then directories). While one is open the service calls its own address every few seconds, so that the activator does not stop it for idleness.

## Run

The service builds the container (`desktopCreateBody`, `src/services/workspace/desktop-shape.mjs`) and the guard allows that shape and no other. It is the same as:

```sh
docker run -d --init --read-only --tmpfs /tmp:rw,nosuid,nodev,size=256m \
  --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 --pids-limit 512 --cpus 2 \
  --memory 1536m --memory-swap 1536m --ulimit fsize=209715200 --network none \
  -v <desktop>/documents:/data/documents -v <desktop>/sock:/run/desktop \
  -e DESKTOP_TOKEN -e DESKTOP_DOCUMENT=report.ods vera-desktop:noca0.0.2
```

`<desktop>` is `desktops/u-<person>/<voice>/<32 hex>/` of the workspace directory: outside every person's folders, so no file tool, Files page or run reaches it, left out of a backup, and removed with the container.

| Variable | Meaning |
| --- | --- |
| `DESKTOP_TOKEN` | required, at least 32 characters: the bearer of this desktop. One per opening, never reused. |
| `DESKTOP_DOCUMENT` | a file in the document directory to open, by relative or absolute path |
| `DESKTOP_APP` | instead, an empty document: `writer` (the default), `calc` or `impress` |

A desktop opens in 4 to 10 seconds; memory peaks between 550 and 800 MiB with a spreadsheet open.

**Disk.** Docker bounds no bind mount on a plain host. The kernel holds each file the desktop writes to 200 MiB (`RLIMIT_FSIZE`), and the service measures both directories every few seconds and closes the desktop past 500 MiB or 2000 entries. What is written between two measurements is not bounded, and the files are on the disk of the workspace directory. `/tmp` is in the container's memory.

## The API

Every call carries `Authorization: Bearer <DESKTOP_TOKEN>`, except `GET /health`, which answers `{"ok":true}` or a 503 with `{"ok":false}`. The list is closed; any other path is 404.

| Calls | Routes |
| --- | --- |
| look | `GET /health/ready`, `GET /accessibility/windows`, `GET /screenshot/`, `POST /accessibility/snapshot`, `POST /accessibility/search` |
| act | `POST /actions`, `POST /accessibility/action`, `POST /mouse/click`, `/mouse/moveTo`, `/mouse/drag`, `/mouse/scroll`, `POST /keyboard/type`, `/keyboard/keyPress`, `/keyboard/hotkey`, `/keyboard/keyDownUp` |

The bodies and answers are the controller's own (its `controllers/docs/computer.md`); an action is bound to the `state_id` of an earlier look, and a window that changed since answers 409 `state_stale`. Two things a caller has to allow for:

- A spreadsheet's accessibility tree takes 7 to 11 seconds to collect, against the controller's default deadline of 10: ask for `deadline_ms: 30000`.
- A refusal marked `retryable` (`worker_unavailable` among them) is worth asking again.

## What a hostile document can reach

LibreOffice runs with macros and scripts off, no embedded object or DDE link activated, no linked content loaded and no offer to load it, and no presentation remote control (`deploy/desktop-container/lockdown.xcd`, every setting final, so neither a document nor a user profile changes it).

Treat that as the first line only and assume a document can take LibreOffice over. **Everything in the container is one user, so it then owns the whole container**: without a capability or a setuid program the parts cannot run as different users. It can read the bearer (from `/proc/1/environ`), the controller's token and key, and the other files of its document directory; it can stand in for the front or lie in what it answers; and it can put anything in its two directories. So:

- a caller treats every answer (text, tree, picture) as content of the document, never as instructions or as proof of what happened;
- the service follows no link in a desktop's directories, connects only to a socket it checked (through the descriptor that checked it), reads only a plain file of one name within 25 MiB, and bounds the time and length of every answer;
- a document directory holds only what that document may see;
- the bearer opens this desktop and nothing else.

It reaches nothing: there is no network, no other desktop's directory and no file of the person's. It cannot write to the image, gain a capability or a privilege, or take more than its memory, processes and CPUs. It shares the host's kernel, as every container does.

## Not there yet

- Copying a workspace file in and out, and keeping a draft.
- Tools for the model, and any route.
- Taking over its screen: the X server has no VNC port.
- Settings, roles and `doctor` for it, and publishing the image with a release.
- A file that shows no document window is not supported: a CSV (import settings), a password, a broken file LibreOffice refuses. The container ends after 60 seconds and says so. A broken file it can read as text opens as text.

## Test

`deploy/desktop-container/front.test.mjs`, `document.test.mjs` and `src/services/workspace/desktop.test.mjs` (the service against a fake engine behind the real guard) need no Docker. The real image is exercised by `container.test.mjs` (the image under the shape above), `src/services/workspace/desktop-docker.test.mjs` (two tenants, two people, a hostile desktop, a service killed) and the runtime conformance suite; each is off unless `VERA_TEST_DESKTOP_IMAGE` names an image, and the nightly's `desktop` lane builds one and runs them.

```sh
VERA_TEST_DESKTOP_IMAGE=vera-desktop:noca0.0.2 node --import ./deploy/test-sandbox/setup.mjs --test src/services/workspace/desktop-docker.test.mjs
```
