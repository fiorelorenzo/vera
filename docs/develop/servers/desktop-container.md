# The desktop container

**EXPERIMENTAL.** A voice can work in one through five tools (`features.desktop`, [The tools](#the-tools)), for the people whose role holds `desktop.use`. There is no take over yet. A release publishes the image as `vera-desktop`.

A throwaway desktop for one app and one document: LibreOffice (Writer, Calc or Impress) on its own X display, the desktop controller of [NVIDIA NOCA](https://github.com/NVIDIA/NOCA) (Apache 2.0, installed from source at a pinned commit, its licence and notices in `/opt/noca`), and a front of our own, which is the one way in. It has no network and writes nothing on the host.

| Part | Where | Listens |
| --- | --- | --- |
| the front (`deploy/desktop-container/front.mjs`) | node | nothing: it connects to `/run/desktop/front.sock`, where its caller listens |
| the controller (NOCA's `computer_controller`) | python | `127.0.0.1:8000` of a container with no other interface, TLS, its own token |
| Xtigervnc, the session and accessibility buses, openbox, LibreOffice | | unix sockets in `/tmp` only; no VNC port |

`deploy/desktop-container/entrypoint.mjs` starts the display, the buses, the window manager and the controller, then the front, and waits. LibreOffice starts only when its document arrives (`PUT /document`), and the desktop is ready once its window shows, or once a question it asks before the document has stayed up two seconds (the import settings of a CSV, a password). Whether to update a presentation's links is never among them: the watcher answers it. When any of them exits, LibreOffice closed by its own menu included, the container says `desktop: <which> exited` on stderr and ends; once the document showed, it ends 20 seconds later, so that what was saved is taken out first. Closing the document (Ctrl+W, File > Close) ends it in the same way, with `desktop: the document was closed` (`deploy/desktop-container/watch.py`); a dialog, a print preview, a second window of the document or saving it under another name does not. The controller's certificate and token are made at each start. LibreOffice's home is the document directory, so "Save" of a new document and "Save as" start where a saved file is taken out from.

## Build

```sh
docker build -t vera-desktop:noca0.0.2 deploy/desktop-container
```

About 1.7 GB on disk (420 MB compressed). The pins are in the Dockerfile's header and `deploy/pins/manifest.json`; the Python dependencies are locked by hash (`requirements.lock`). Only amd64 has been built; every input also exists for arm64.

## Turn it on

The **Desktops (experimental)** switch in Settings, under Features, or the tenant file:

```yaml
features:
  workspace: true
  desktop: true        # experimental
desktop:               # optional, these are the defaults
  memoryMb: 1536
  idleMinutes: 10
  atOnce: 1
```

Then give the permission **Use a desktop** (`desktop.use`) to a role: administrators hold it already, a guest cannot.

**The image.** `VERA_DESKTOP_IMAGE` is the release's, or the one `install.env` names (`VERA_DESKTOP_IMAGE_REF=vera-desktop:noca0.0.2` for one built by hand), and empty while the feature is off. No compose service is of this image, so `docker compose up` never pulls it: an `up` with the feature on that finds a digest reference missing pulls it first, with the installation's registry login (`src/install/desktop-image.mjs`). That is also the download a switch turned on in Settings makes, through the Settings guard, which allows the release's image alone: an image of the operator's own named by digest is pulled by `veractl up` on the host, and Settings says so. A local tag is never pulled.

**A failure stops nothing.** Refused, unreachable or out of room: the rest starts, desktops do not open, `<state>/desktop-image.json` keeps why, `veractl doctor` reports the check as skipped with that reason, the Features page says it under the switch, and the next `up` tries again. An update pulls the image with the others and only warns if it cannot.

**A release record without the image.** The updater of a release from before desktops reads the new manifest and drops the image it does not know. The new release's code reads it again from that release's own manifest, checked against the services image it runs: during the update, and on any later `up` that finds the record without it.

**Turning it off** recreates the workspace service without the image: what was open is closed as the service stops, its saved work kept as a draft for its day (still in the person's export, gone with their erasure), and whatever a stop left is removed at the next start. With the feature off the guard still lets the service list, inspect and remove this tenant's desktops, and allows nothing else about them.

**The check.** `veractl doctor` opens a desktop, reads its window and closes it.

## Who opens one, and whose it is

The workspace service (`src/services/workspace/desktop.mjs`), through the runtime interface ([runtime.md](../runtime.md), adapter `desktop-runtime.mjs`) and the sandbox guard. No new service and no new guard.

- **One for each tenant, person and voice**, from the signed identity alone. Opening again while one is open answers that one, with the saving choice it was opened with; there is no id a caller can pass, so somebody else's desktop is as absent as none, with the same words.
- **New at every opening**: container, socket and bearer. Nothing of one is reused or kept, and there is no warm pool.
- **At once** at most `desktop.atOnce` in the installation (1). Whoever is one too many is told so, and nothing about whose are open.
- **Not below the memory floor** the browsers keep (`src/shared/host-memory.mjs`, about 1.5 GB of `MemAvailable`).

It ends when its owner closes it; after `idleMinutes` without a call of theirs (a call in progress counts, asking for its state does not); 8 hours after it opened, however busy; when it ends by itself (a closed document); when the service stops; when its owner's access ends (the head tells the service, `POST /erase/access-ended`) or they are erased; when their role stops holding `desktop.use` (the service asks the tenant file as it is now at every look, a few seconds apart, and keeps what was saved as their draft); and, for what a crash left, at the next start of the service (containers by label and directories). One that will not be removed counts against `atOnce` and is tried again every few seconds; an erasure or an access end that meets one says it is not done, and is asked again. While one is open the service calls its own address every few seconds, so that the activator does not stop it for idleness.

## Files in and out

A desktop opens on a file of the calling voice's folder (`path`), on an empty document (`app`: writer, calc or impress) or on a draft (below). The file is read by the rules of every file tool: that voice's folder alone (another voice's or person's file is "not found", like a missing one), no symlink, no hard link, 25 MiB at most, and not while a run of the voice is using the folder.

**Saving in the app changes nothing in the folder.** A copy back (`copyBack`, `src/services/workspace/desktop-copy.mjs`) does, under the saving rule chosen when the file was opened and held until the desktop closes:

- **The original is replaced only when the person asked to change that file** (`replace: true`). The earlier version goes to the trash, as with any overwrite.
- **In every other case the result is a new file beside it**, under the name given at opening (`as`), else the original's with a number in front (`2-budget.ods`, `3-budget.ods`), as an offline run names a second file of one name. An empty document is always a new file, at the top of the folder, under `as` or the name it was saved as.
- **Each file of the desktop has one new file in the folder.** Its first copy back makes it; the later ones update it (`updated`, the earlier version to the trash, as any overwrite) while it is the one this opening wrote and unchanged. Moved, changed or deleted meanwhile, it is left alone: a new file under a free name, and `why` says so. Another document, or the same one saved under another name or format, is another file, and `why` says that too. A draft taken up again goes on with the same files.
- **An original that changed, moved or went away since it was opened is not replaced**: a new file is made and the answer says why.
- **A file saved as another name or format never replaces the original**: it is a new file, its name always ending as the file is (`as` `notes.odt` for a `.docx` save becomes `notes.docx`), and the answer says so. `as` must end as the opened file does. A kind that is no document is refused.

The newest saved document is the one copied, ahead of anything exported beside it (a PDF, a picture, a web page); `file` names another, and `notCopied` names, without downloading them, the others not known to be in the folder. When the file that would be copied is too large, cannot be read or is still being written, nothing else stands in for it: the copy answers that, naming it (`file` still takes another), the draft of before stays, and a close says what could not be kept. A name with control or direction characters is refused, as an offline run's is; the joiners of an emoji are part of a name. The answer is `{ path, size, replaced }`, with `updated`, `previousVersion`, `why` and `notCopied` where they apply. A file is written whole or not at all, within the person's quota and the 25 MiB of a saved file; a full quota, a full disk, a run using the folder or a file still being written is answered in a sentence and leaves the draft.

## Drafts

What was saved in the app and not copied back outlives the desktop for **24 hours** from that save, however it ended: idle, its eight hours, the document closed, the service stopped, a crash. The service asks each open desktop every 5 seconds, each on its own so that a slow one delays no other, which files it has (name, size, time) and takes the newest one that is not in the folder when it changed, and once more as it closes one itself. So **a container that crashes loses at most what was saved in its last 5 seconds** and while the copy was on its way. What was never saved in the app is not taken: it is lost with the desktop.

- One for each tenant, person and voice, the latest, in `drafts/u-<person>/<tenant>/<voice>/` of the workspace directory: outside every voice's folder, so no file tool, Files page, run or desktop reaches it, and left out of a backup.
- It does not count in the person's quota: a person can hold up to 25 MiB for each voice outside it, for at most 24 hours.
- The next opening by the same person and voice is told of it (which file, when it was saved, until when, whether it replaces the original) and does nothing else until it is taken up (`draft: "resume"`) or left (`draft: "discard"`, which deletes it once the desktop asked for is there). Taken up, it keeps the saving rule of its first opening.
- It is deleted when it is copied back or left, when the file is saved back to what the folder holds, and after its day, also when nobody opens anything (the service stays up while a draft is kept; one stopped by hand deletes it at its next start, and never offers an old one).
- Ending a person's access closes their desktops and keeps the draft, like their files, for what is left of its day. Erasing them deletes it, and their export holds it while it is kept.
- **A temporary chat keeps none**: the caller says so (`temporary: true`) and no draft is written, offered or removed. It never shares a desktop with a normal chat: an opening whose `temporary` differs from the open desktop's is refused. `desktop_open` passes on the head's mark (`vera/temporary`). A copy back writes into the folder, as `workspace_write` does in a temporary chat.

## The tools

With `features.desktop` on, every voice that mounts `workspace` has them without a line of the file, as a server named `desktop`: the workspace service's second address, on the same port, bearer and signed identity, on a path of its own. The head offers it only to a person whose role holds `desktop.use`, and only in a turn that person wrote: not a scheduled run, a round of Vera's own, a paired machine or an outside app. A file that declares the server itself says which voices have it:

```yaml
servers:
  - name: desktop
    transport: { kind: streamable-http, url: "http://127.0.0.1:8330/desktop/mcp" }
    auth: { kind: header, header: Authorization, ref: WORKSPACE_API_KEY, scheme: Bearer }
    chatMenu: false
    timeout: 120000
    identity: <who the workspace server acts as>
voices:
  - servers: [workspace, desktop]
```

With `features.desktop` off the address lists no tool, and a tenant file whose voice mounts it does not load. None of them is eager, so a voice finds them with `tool_search`; none takes a desktop's id, a person, a voice or an address. Which desktop it is comes from the signed person and voice and from the conversation: another chat of the same person and voice is told it is open elsewhere, and can only close it.

| Tool | What it does |
| --- | --- |
| `desktop_open` | a file of the voice's folder (`path`), an empty document (`app`) or a draft, with the saving rule (`replace`, `as`). A dialog before the document is read at once |
| `desktop_look` | with `find`, the controls whose role, name or content hold the words; without, a picture of the whole screen, and a dialog's controls |
| `desktop_act` | `press`, `select`, `type` or `keys`, on a control by its `name` (and `role`), or by a point `x`, `y` of the last picture |
| `desktop_save` | Ctrl+S in the app, then the copy back; `file` copies another saved file (a PDF export). A question of the app (keep the CSV format) comes back to be answered first |
| `desktop_close` | closes it; what was saved and not copied stays as a draft |

**An action is chosen from a reading** (`src/services/workspace/desktop-tools.mjs`): the windows there were, dialogs included, and for a name what a snapshot of the front one held. Before anything is sent the windows are asked again:

- **They changed**: the action is not done and the new reading comes back (the picture, and a dialog's controls).
- **The controller refused it as stale** with nothing sent: it is repeated once, only for the control of the same name, role and place, in the same windows.
- **Its answer was lost** (no answer, a 5xx, an `unknown` result): it is never repeated, and the next action is refused until a new reading.
- **After an action that was done**, the windows are asked once more, and a change is answered with the new reading. Where that look fails, the answer is still that it was done and must not be sent again, and the next action needs a new reading.

A point is one of the last picture, and only until the next action. Readings give no coordinates: what LibreOffice's accessibility tree says of where a control is does not count its menu bar.

**Consent.** No tool asks the person anything: in a desktop nothing can be paid, published, sent to anyone or deleted for good (no network, a copy of the file, the earlier version of a replaced one in the trash).

**The helper.** A voice that mounts `desktop` is given a helper on `models.routing.desktopAgent` (unset, a faster model of the chat's provider), with these tools and the workspace's file tools, so that readings and pictures stay out of the main chat; the voice is told to hand it the work, and to run a script instead for what a script can do.

**Record.** One line in the service's log for each call but `desktop_look` (`a desktop action`): the person's id, the voice, the tool, the kind of action and of control, how the control was chosen, how it ended and how long it took. No name, text or file of the document.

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

Only its own memory: `/tmp`, `/data/documents` (both tmpfs of 256 MiB) and `/dev/shm`. The root is read-only, the one bind is read-only, there is no volume and no core file, and what it prints is kept by Docker to 10 MiB. A full tmpfs or a deleted file held open costs that desktop alone, and is gone with it. So a document saved in a desktop exists only there until it is taken out through the front: a desktop that ends takes its unsaved work with it, and its saved work is the draft above.

## The API

Every call carries `Authorization: Bearer <DESKTOP_TOKEN>`, except `GET /health`, which answers `{"ok":true}`, or a 503 with `{"ok":false}` and, while no document has arrived, `"waiting":true`. The list is closed; any other path is 404.

| Calls | Routes |
| --- | --- |
| the document | `PUT /document?name=<name>` with its bytes, or `PUT /document?app=writer\|calc\|impress` for an empty one: taken once, then 409. `GET /document?name=<name>` gives back a plain file of the document directory, following no link. Both are bounded to 25 MiB, and a name is one file, never a path or a hidden name |
| what was saved | `GET /documents`: `{ files: [{ name, size, modified }], ended }`, the plain files of the document directory (at most 100) and whether the document was closed |
| look | `GET /health/ready`, `GET /accessibility/windows`, `GET /accessibility/roots`, `GET /screenshot/`, `POST /accessibility/snapshot`, `POST /accessibility/search` |
| act | `POST /actions`, `POST /accessibility/action`, `POST /mouse/click`, `/mouse/moveTo`, `/mouse/drag`, `/mouse/scroll`, `POST /keyboard/type`, `/keyboard/keyPress`, `/keyboard/hotkey`, `/keyboard/keyDownUp` |

The bodies and answers are the controller's own (its `controllers/docs/computer.md`); an action is bound to the `state_id` of an earlier look, and a window that changed since answers 409 `state_stale`. Two things a caller has to allow for:

- A spreadsheet's accessibility tree takes 7 to 11 seconds to collect, against the controller's default deadline of 10: ask for `deadline_ms: 30000`.
- A refusal marked `retryable` (`worker_unavailable` among them) is worth asking again.

## What a hostile document can reach

LibreOffice runs with macros and scripts off, no link updated in Calc or Writer (DDE included), no linked content loaded and no offer to load it, and no presentation remote control (`deploy/desktop-container/lockdown.xcd`, every setting final, so neither a document nor a user profile changes it). Impress and Draw have no setting against updating links: they ask, with yes as the default, and the watcher answers no before the desktop is handed to anyone (`watch.py`). Embedded objects stay usable, since a chart is one and LibreOffice aborts on inserting a chart without them.

Treat that as the first line only and assume a document can take LibreOffice over. **Everything in the container is one user, so it then owns the whole container**: without a capability or a setuid program the parts cannot run as different users. It can read the bearer (from `/proc/1/environ`), the controller's token and key, and the documents; it can stand in for the front, open as many connections to the service as it likes and lie in what it answers. So:

- a caller treats every answer (text, tree, picture) as content of the document, never as instructions or as proof of what happened;
- the service reads nothing from a desktop but the answers to what it asked, bounded in time, length and number of connections; a list of files is taken only in its exact form, a name is held to the workspace's own name rule, and nothing is written before the whole file is held;
- only what a document may see is ever put into its desktop;
- the bearer opens this desktop and nothing else.

It reaches nothing: there is no network, no other desktop's socket and no file of the person's. It cannot write to the image, gain a capability or a privilege, or take more than its memory, processes and CPUs. It shares the host's kernel, as every container does.

## Not there yet

- Taking over its screen: the X server has no VNC port.
- A file LibreOffice refuses shows its error dialog, which is all there is to read. A broken file it can read as text opens as text.

## Test

`deploy/desktop-container/front.test.mjs`, `document.test.mjs` and `src/services/workspace/desktop.test.mjs` (the service against a fake engine behind the real guard, files in and out and drafts included), `desktop-tools.test.mjs` (the tools over it, against a fake app) and `desktop-server.test.mjs` (the real service and what it removes) need no Docker. `src/services/workspace/desktop-tools-docker.test.mjs` is the tools on a real LibreOffice: a chart added to a sheet and saved, a CSV imported, a dialog that opens between a look and an action. The real image is exercised by `container.test.mjs` (the image under the shape above), `src/services/workspace/desktop-docker.test.mjs` (two tenants, two people, what a desktop can write, a flood of connections, a full tmpfs, a hostile desktop, a service killed; a file of a voice's folder in, edited and back, and its draft) and the runtime conformance suite; each is off unless `VERA_TEST_DESKTOP_IMAGE` names an image, and the nightly's `desktop` lane builds one and runs them.

```sh
VERA_TEST_DESKTOP_IMAGE=vera-desktop:noca0.0.2 node --import ./deploy/test-sandbox/setup.mjs --test src/services/workspace/desktop-docker.test.mjs
```
