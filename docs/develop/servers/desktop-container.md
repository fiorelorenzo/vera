# The desktop container

**EXPERIMENTAL. Nothing in Vera starts it yet**, and no release publishes it: it is an image and its test.

A throwaway desktop for one app and one document: LibreOffice (Writer, Calc or Impress) on its own X display, the desktop controller of [NVIDIA NOCA](https://github.com/NVIDIA/NOCA) (Apache 2.0, installed from source at a pinned commit, its licence and notices in `/opt/noca`), and a front of our own, which is the one way in. It runs with no way out beyond the network it shares with its caller.

| Part | Where | Listens |
| --- | --- | --- |
| the front (`deploy/desktop-container/front.mjs`) | node | port 8932, every address of the container |
| the controller (NOCA's `computer_controller`) | python | `127.0.0.1:8000`, TLS, its own token |
| Xtigervnc, the session and accessibility buses, openbox, LibreOffice | | unix sockets only; no VNC port |

`deploy/desktop-container/entrypoint.mjs` starts them all, waits until the controller sees LibreOffice's window and only then opens the front. When any of them exits, LibreOffice closed by its own menu included, the container ends with `desktop: <which> exited` on stderr. Closing the document (Ctrl+W, File > Close) ends it too, with `desktop: the document was closed` (`deploy/desktop-container/watch.py`); a dialog, a print preview, a second window of the document or saving it under another name does not. The controller's certificate and token are made at each start.

## Build

```sh
docker build -t vera-desktop:noca0.0.2 deploy/desktop-container
```

About 1.7 GB on disk (420 MB compressed). The pins are in the Dockerfile's header and `deploy/pins/manifest.json`; the Python dependencies are locked by hash (`requirements.lock`). Only amd64 has been built; every input also exists for arm64.

## Run

The confinement is part of the design, not an option:

```sh
docker network create --internal -o com.docker.network.bridge.gateway_mode_ipv4=isolated <network>
docker run -d --init --read-only --tmpfs /tmp:rw,nosuid,nodev,size=256m \
  --cap-drop ALL --security-opt no-new-privileges --user 10001 --pids-limit 512 \
  --memory 1500m --memory-swap 1500m --network <network> --dns 192.0.2.1 \
  -v <documents>:/data/documents -e DESKTOP_TOKEN -e DESKTOP_DOCUMENT=report.ods \
  vera-desktop:noca0.0.2
```

- **`gateway_mode_ipv4=isolated` matters** (Docker 28 or later). A plain `--internal` network still gives the host an address on the bridge, where a container reaches whatever the host listens on unless the host's firewall stops it. Isolated, the host has none, so it cannot call the front either: the caller has to be on the network, as the browser container's egress sidecar is.
- **One network per desktop**, holding the desktop and its caller and no other desktop. The desktop can reach its caller on it, by name, so **the caller must listen on nothing on that network and must not be a way out** (no proxy, router or resolver for it).
- **The document directory** is `/data/documents`: a volume, or a host directory that uid 10001 can write. LibreOffice saves there, and nothing else outlives the container.

| Variable | Meaning |
| --- | --- |
| `DESKTOP_TOKEN` | required, at least 32 characters: the bearer of this desktop. One per desktop, never reused. |
| `DESKTOP_DOCUMENT` | a file in the document directory to open, by relative or absolute path |
| `DESKTOP_APP` | instead, an empty document: `writer` (the default), `calc` or `impress` |

Ready in 4 to 10 seconds after `docker run`; memory peaks between 550 and 800 MiB with a spreadsheet open.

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

Treat that as the first line only and assume a document can take LibreOffice over. **Everything in the container is one user, so it then owns the whole container**: without a capability or a setuid program the parts cannot run as different users. It can read the bearer (from `/proc/1/environ`), the controller's token and key, the other files of the document directory, and it can stand in for the front or lie in what it answers. So:

- a caller treats every answer (text, tree, picture) as content of the document, never as instructions or as proof of what happened;
- a document directory holds only what that document may see;
- the bearer opens this desktop and nothing else.

On the network described above it reaches its caller and nothing else: not the internet, a name server, the Docker host or another desktop. It cannot write to the image, gain a capability or a privilege, or take more than its memory and process limits. It shares the host's kernel, as every container does.

## Not there yet

- Starting it from Vera, its runtime adapter and Docker policy, and publishing it with a release.
- Tools for the model.
- Taking over its screen: the X server has no VNC port.
- A file that shows no document window is not supported: a CSV (import settings), a password, a broken file LibreOffice refuses. The container ends after 60 seconds and says so. A broken file it can read as text opens as text.

## Test

`deploy/desktop-container/front.test.mjs` and `document.test.mjs` need no Docker. `container.test.mjs` runs the real image under the confinement above and is off unless named; the nightly's `desktop` lane builds the image and runs it.

```sh
VERA_TEST_DESKTOP_IMAGE=vera-desktop:noca0.0.2 node --import ./deploy/test-sandbox/setup.mjs --test deploy/desktop-container/container.test.mjs
```
