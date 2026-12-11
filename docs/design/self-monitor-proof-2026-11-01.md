# Installation check proof: a Docker-in-Docker server, 2026-11-01 (LOR-783)

A throwaway `docker:dind` (Docker 29.9.2, 6 GB memory ceiling) under the box's second Docker-in-Docker lock, removed afterwards with its volume and the image built for it. The product's services image was
built from this branch (`docker build --target services` from a `git archive` of the commit), loaded with the head's base image and `mongo:8.0.20`; `install.sh` was copied in. Memory is off, ingress `none`, preset `minimal`
(the head, its database and `websearch`). Nothing of the box's own installation was read or written.

## What ran

1. `install.sh --version selfmon --head-image <base> --domain proof.example.test --ingress none --features minimal --yes`: exit 0, `doctor` passed. The installer made the first administrator and recorded
   `access.ownerUserId` in the tenant.
2. `features.selfMonitor: true` in the tenant file and the installer again (it keeps the tenant): `assistant-self-monitor` and `assistant-docker-guard-monitor` started and `doctor` listed both
   (`unit assistant-self-monitor: pass`, `unit assistant-docker-guard-monitor: pass`).
3. The owner's one device: a subscription in the push directory (`<state>/push/subscriptions.json`) whose endpoint is a stand-in push service on `127.0.0.1:9911`. The stand-in decrypts what it receives (RFC 8291,
   with the subscription's own keys) and records the request, so what is shown below is what a phone would be handed, after the product's own signing and encryption (`pushToEveryDevice`, the VAPID key the installer made).
4. Two minutes of a healthy installation: `state.json` held every part (`docker`, the containers, the way in, the `websearch` server) as `ok`, and the stand-in had received nothing.
5. `docker stop assistant-websearch` at 09:05:00. The monitor's log: `assistant-websearch: failed once (container is exited)`, then at the second pass
   `[self-monitor] told the owner: assistant-websearch is not working: container is exited.` The stand-in received, 110 seconds after the stop (09:06:50):

```
POST /push/owner-phone   Urgency: high  TTL: 600  Authorization: vapid t=...
{"from":"Assistant · installation check","text":"assistant-websearch is not working: container is exited.",
 "path":"/settings?area=features","tag":"health-assistant-websearch"}
```

   Two more minutes while it stayed stopped: the log said `assistant-websearch: broken (container is exited)` each pass and the stand-in's count stayed at 1.
6. `docker start assistant-websearch` at 09:09:06. One passing pass is not a recovery; the second one, 106 seconds after the start (09:10:52), pushed:

```
{"from":"Assistant · installation check","text":"assistant-websearch is working again.",
 "path":"/settings?area=features","tag":"health-assistant-websearch"}
```

   (the same tag, so on a phone the recovery replaces the break). The stand-in's count was 2 two minutes later, and `state.json` had the check `ok`, `owes: null`.

Total: two pushes, one at the break and one at the recovery, each within two minutes.

## Not shown by this run, and why

- The Settings panel's data path (`GET /v1/health` through the head's proxy) was not run in this install: `features.settings` was off in the `minimal` preset. The panel's states were rendered from the real component with a
  stubbed API (1440 and 390 px, light and dark; `~/.cache/renders/lor-783/`), and the service's read, the proxy's route table and the component have their own tests.
- The run happened before one change: the `websearch` server check (the real `tools/call`, every five minutes) showed up in `state.json` and failed once during the restart (`initialize: fetch failed`). The check now leaves the
  install's own loopback servers to their containers (`probedServers`), so one stopped service is one notice and not two; the connectors with a key of their own, the case that check is for, are what it calls. A unit test
  covers the selection; the DinD run was not repeated.
- A real phone: the stand-in is the push service's side of the contract, not Google's or Apple's.
