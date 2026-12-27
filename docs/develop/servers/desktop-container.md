# The desktop container

**EXPERIMENTAL.** The workspace service can open one (`features.desktop`), but nothing in Vera does yet: there is no route and no tool, and no release publishes the image.

A throwaway desktop for one app and one document: LibreOffice (Writer, Calc or Impress) on its own X display, the desktop controller of [NVIDIA NOCA](https://github.com/NVIDIA/NOCA) (Apache 2.0, installed from source at a pinned commit, its licence and notices in `/opt/noca`), and a front of our own, which is the one way in. It has no network and writes nothing on the host.

| Part | Where | Listens |
| --- | --- | --- |
| the front (`deploy/desktop-container/front.mjs`) | node | nothing: it connects to `/run/desktop/front.sock`, where its caller listens |
| the controller (NOCA's `computer_controller`) | python | `127.0.0.1:8000` of a container with no other interface, TLS, its own token |
| Xtigervnc, the session and accessibility buses, openbox, LibreOffice | | unix sockets in `/tmp` only; no VNC port |

`deploy/desktop-container/entrypoint.mjs` starts the display, the buses, the window manager and the controller, then the front, and waits. LibreOffice starts only when its document arrives (`PUT /document`), and the desktop is ready once its window shows. When any of them exits, LibreOffice closed by its own menu included, the container ends with `desktop: <which> exited` on stderr. Closing the document (Ctrl+W, File > Close) ends it too, with `desktop: the document was closed` (`deploy/desktop-container/watch.py`); a dialog, a print preview, a second window of the document or saving it under another name does not. The controller's certificate and token are made at each start.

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

and name the built image in `install.env`: `VERA_DESKTOP_IMAGE_REF=vera-desktop:noca0.0.2`, then `veractl up`. With the feature off, or no image named, no desktop opens: the guard still lets the service list, inspect and remove this tenant's desktops, so that one left from before is cleared at the next start, and allows nothing else about them. The switch is not on the Settings page: it is written in the tenant file.

## Who opens one, and whose it is

The workspace service (`src/services/workspace/desktop.mjs`), through the runtime interface ([runtime.md](../runtime.md), adapter `desktop-runtime.mjs`) and the sandbox guard. No new service and no new guard.

- **One for each tenant, person and voice**, from the signed identity alone. Opening again while one is open answers that one; there is no id a caller can pass, so somebody else's desktop is as absent as none, with the same words.
- **New at every opening**: container, socket and bearer. Nothing of one is reused or kept, and there is no warm pool.
- **At once** at most `desktop.atOnce` in the installation (1). Whoever is one too many is told so, and nothing about whose are open.
- **Not below the memory floor** the browsers keep (`src/shared/host-memory.mjs`, about 1.5 GB of `MemAvailable`).

It ends when its owner closes it; after `idleMinutes` without a call of theirs (a call in progress counts, asking for its state does not); 8 hours after it opened, however busy; when it ends by itself (a closed document); when the service stops; when its owner's access ends (the head tells the service, `POST /erase/access-ended`) or they are erased; and, for what a crash left, at the next start of the service (containers by label and directories). One that will not be removed counts against `atOnce` and is tried again every few seconds; an erasure or an access end that meets one says it is not done, and is asked again. While one is open the service calls its own address every few seconds, so that the activator does not stop it for idleness.

## Run

The service builds the container (`desktopCreateBody`, `src/services/workspace/desktop-shape.mjs`) and the guard allows that shape and no other. It is the same as:

```sh
docker run -d --init --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m --tmpfs /data/documents:rw,nosuid,nodev,noexec,size=256m,mode=0700,uid=1000,gid=1000 \
  --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 --pids-limit 512 --cpus 2 \
  --memory 1536m --memory-swap 1536m --ulimit core=0 --network none --log-opt max-size=10m --log-opt max-file=1 \
  -v <desktop>:/run/desktop:ro -e DESKTOP_TOKEN vera-desktop:noca0.0.2
```

`DESKTOP_TOKEN`, at least 32 characters, is its one variable: the bearer of this desktop, one per opening, never reused.

A desktop waits for its document about 5 seconds after its container starts and is ready in 6 to 11; memory peaks between 450 and 900 MiB with a document open, and what its two tmpfs hold counts in the same limit.

## The way in

The service makes `desktops/u-<person>/<voice>/<32 hex>/` of the workspace directory, listens on `front.sock` in it and binds that directory, read-only, into that one container. The directory is outside every person's folders, so no file tool, Files page or run reaches it, is left out of a backup, holds the socket and nothing else, and goes with the container.

The front connects to the socket and serves HTTP over the connections it opened, keeping two waiting; each takes one request (`dial`, `front.mjs`). The service (`desktop-link.mjs`) assumes the other end may be taken over: at most 16 connections at once, at most 4 waiting for a call, a waiting one dropped after a minute or at the first byte it sends unasked, and every answer bounded in time and length.

## What it can write

Only its own memory: `/tmp`, `/data/documents` (both tmpfs of 256 MiB) and `/dev/shm`. The root is read-only, the one bind is read-only, there is no volume and no core file, and what it prints is kept by Docker to 10 MiB. A full tmpfs, a deleted file held open or a million names cost that desktop alone, and are gone with it. So a document saved in a desktop exists only there until it is taken out through the front: a desktop that ends takes its unsaved and saved work with it.

## The API

Every call carries `Authorization: Bearer <DESKTOP_TOKEN>`, except `GET /health`, which answers `{"ok":true}`, or a 503 with `{"ok":false}` and, while no document has arrived, `"waiting":true`. The list is closed; any other path is 404.

| Calls | Routes |
| --- | --- |
| the document | `PUT /document?name=<name>` with its bytes, or `PUT /document?app=writer\|calc\|impress` for an empty one: taken once, then 409. `GET /document?name=<name>` gives back a plain file of the document directory, following no link. Both are bounded to 25 MiB, and a name is one file, never a path or a hidden name |
| look | `GET /health/ready`, `GET /accessibility/windows`, `GET /screenshot/`, `POST /accessibility/snapshot`, `POST /accessibility/search` |
| act | `POST /actions`, `POST /accessibility/action`, `POST /mouse/click`, `/mouse/moveTo`, `/mouse/drag`, `/mouse/scroll`, `POST /keyboard/type`, `/keyboard/keyPress`, `/keyboard/hotkey`, `/keyboard/keyDownUp` |

The bodies and answers are the controller's own (its `controllers/docs/computer.md`); an action is bound to the `state_id` of an earlier look, and a window that changed since answers 409 `state_stale`. Two things a caller has to allow for:

- A spreadsheet's accessibility tree takes 7 to 11 seconds to collect, against the controller's default deadline of 10: ask for `deadline_ms: 30000`.
- A refusal marked `retryable` (`worker_unavailable` among them) is worth asking again.

## What a hostile document can reach

LibreOffice runs with macros and scripts off, no embedded object or DDE link activated, no linked content loaded and no offer to load it, and no presentation remote control (`deploy/desktop-container/lockdown.xcd`, every setting final, so neither a document nor a user profile changes it).

Treat that as the first line only and assume a document can take LibreOffice over. **Everything in the container is one user, so it then owns the whole container**: without a capability or a setuid program the parts cannot run as different users. It can read the bearer (from `/proc/1/environ`), the controller's token and key, and the documents; it can stand in for the front, open as many connections to the service as it likes and lie in what it answers. So:

- a caller treats every answer (text, tree, picture) as content of the document, never as instructions or as proof of what happened;
- the service reads nothing from a desktop but the answers to what it asked, bounded in time, length and number of connections;
- only what a document may see is ever put into its desktop;
- the bearer opens this desktop and nothing else.

It reaches nothing: there is no network, no other desktop's socket and no file of the person's. It cannot write to the image, gain a capability or a privilege, or take more than its memory, processes and CPUs. It shares the host's kernel, as every container does.

## Not there yet

- Copying a workspace file in and out, and keeping a draft.
- Tools for the model, and any route.
- Taking over its screen: the X server has no VNC port.
- Settings, roles and `doctor` for it, and publishing the image with a release.
- A file that shows no document window is not supported: a CSV (import settings), a password, a broken file LibreOffice refuses. The container ends after 60 seconds and says so. A broken file it can read as text opens as text.

## Test

`deploy/desktop-container/front.test.mjs`, `document.test.mjs` and `src/services/workspace/desktop.test.mjs` (the service against a fake engine behind the real guard) and `desktop-server.test.mjs` (the real service and what it removes) need no Docker. The real image is exercised by `container.test.mjs` (the image under the shape above), `src/services/workspace/desktop-docker.test.mjs` (two tenants, two people, what a desktop can write, a flood of connections, a full tmpfs, a hostile desktop, a service killed) and the runtime conformance suite; each is off unless `VERA_TEST_DESKTOP_IMAGE` names an image, and the nightly's `desktop` lane builds one and runs them.

```sh
VERA_TEST_DESKTOP_IMAGE=vera-desktop:noca0.0.2 node --import ./deploy/test-sandbox/setup.mjs --test src/services/workspace/desktop-docker.test.mjs
```
