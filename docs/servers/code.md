# Vera Code

Vera Code works the tracker cards a person delegates to Vera, on that person's own machines (`docs/decisions.md`, "Vera Code will work delegated tracker cards"). This page is its service: the one holder of a tracker's token, of the claims and of the queue. It does not take cards yet: the tracker's webhook and the runner are still to come. What it keeps them in (the claims, the queue, the writes owed to the tracker) is below.

## Where it runs

| | |
| --- | --- |
| Compose service | `code` (container `vera-code`, profile `code`), on `features.code` (default off). Always on while the flag is on: a tracker wants an answer to a webhook within seconds |
| Code | `src/services/code/` |
| Port | 8329 on `127.0.0.1` (`code.port`) |
| State | `VERA_STATE_DIR` under the services' home (`.local/state/vera/<tenant>/code/`), carried by the installation's backup |
| Health | `GET /health`, which the container's healthcheck and so `veractl doctor` read |

With the flag off the compose project has no profile, no variable and no container of it, and it is given no credential.

## Configuration in `tenant.yaml`

```yaml
features:
  code: true
code:
  installations:
    - id: personal-linear
      tracker: linear
      credential: LINEAR_TOKEN   # the name in `credentials`, never the value
      archiveDone: { at: 240, downTo: 220 }   # optional, for a plan with a cap on unarchived cards
credentials:
  LINEAR_TOKEN: linear.token
```

The service is given a copy of the tokens its installations name and no other credential.

## State

One file, `board.json`, replaced atomically: the cards and their claims, the writes owed to the tracker, the keys already sent and the writes the tracker refused. A change that touches two of these is one rename, so a crash leaves all of it or none.

## Claims

A delegation is queued once: the event that said it is remembered, and a replay starts nothing. A runner with room is given the next card by priority (none last) and then age, after the service reads it again: a card closed or taken back while it waited is dropped.

A claim carries an epoch and a lease of three heartbeats (30 s each, so 90 s; never under a minute). A runner that lets it run out is presumed lost: the card is queued again, the next claim has a higher epoch, and the old runner's heartbeats, messages and release are refused. A restart of the service changes nothing: the claims are on disk.

## Tracker writes

Everything a run says is stored before the runner is answered, and leaves in order within its card. Each write has a key (the card, the delegation and the runner's name for the event); the tracker creates the comment or activity under an id derived from that key, and a write that was already tried is looked up before it is sent again, so a lost answer or a restart posts nothing twice.

Writes are paced (at most 3000 an hour for a workspace, bursts of 30). Only the latest unsent ephemeral activity of a card is kept. A spent request budget (until Linear's reset) or a refused token (retried each minute) stops the workspace's writes and keeps them; a network failure is retried with a growing delay up to five minutes; a write the tracker refuses for good is dropped and recorded.

## Archiving

With `archiveDone`, the service counts the workspace's unarchived cards once an hour and, at `at` or more, archives the oldest finished or cancelled ones until `downTo` are left.
