# Removing a browser profile: a Docker-in-Docker proof, 2026-11-01 (LOR-790)

A throwaway `docker:29-dind` (pinned as `packages/install/isolation-image.mjs` pins it), memory off, run under the box's Docker-in-Docker lock and removed afterwards. In it: the services image built
from this branch (`docker build --target services`) and the browser image, loaded with `docker load`; `packages/install/docker-guard.mjs` in `DOCKER_GUARD_MODE=settings` on a volume socket; and the real
Settings service (`packages/settings/service.mjs`) on the dind's host network with `DOCKER_HOST` pointing at that socket, serving a tenant with `harness: container`, one voice (`acme`) and the made-profile range 19720 to 19729.
Every call went through the service's HTTP API with the bearer and a signed identity of the tenant's owner. What the proof does not install: the head, Mongo and the rest of the compose project; the service's executor was not used.

```
1 list at the start: {"enabled":true,"canCreate":true,"profiles":[]}
2 create: {"status":201,"name":"proofshop","removable":true,"createdHere":true}
3 import (starts the browser container, writes the store, stops it): {"status":200,"total":1,"landed":1,...}
4 list after create: [{"name":"proofshop","state":"down","removable":true}]

container assistant-browser-acme--proofshop           Exited (0)
container assistant-browser-acme--proofshop--egress   Exited (0)
volume    assistant-browser-acme--proofshop--profile      (labels: created=true, port=19720, profile=proofshop, tenant=acme)
volume    assistant-browser-acme--proofshop--workspace
network   assistant-browser-acme--proofshop--net

5 DELETE /v1/browsers/proofshop: {"status":200,"name":"proofshop","removed":true}
6 list after removal: []
7 DELETE it again: 404
8 DELETE the tenant file's voice (not in the list: not found): 404
(no object of proofshop)
```

The guard's own log for the removal: `allowed DELETE` of the two containers, the network and the two volumes, and for the voice (`assistant-browser-acme--acme`, its `--profile` volume and its `--net` network, asked for from the Settings container with the
Docker CLI) `refused DELETE ...: belongs to the profile acme, which the tenant file names: the operator removes it, not Settings`. The audit trail has `browser.create`, `browser.import`, `browser.remove` (ok), and the two refused removals, none carrying a cookie.

Not run here: `harness: local` against a real `chrome-profiles` (its test stubs the tool and a registry in a scratch HOME), and the Italian rendering of the dialog (the preview page stayed in English; both languages' strings are in the locale files and checked by `i18n-parity`).
