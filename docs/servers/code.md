# Vera Code

Vera Code works the tracker cards a person delegates to Vera, on that person's own machines (`docs/decisions.md`, "Vera Code will work delegated tracker cards"). This page is its service: the one holder of a tracker's token, of the claims and of the queue. It does not take cards yet: the tracker's webhook and the runner are still to come.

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
credentials:
  LINEAR_TOKEN: linear.token
```

The service is given a copy of the tokens its installations name and no other credential.
