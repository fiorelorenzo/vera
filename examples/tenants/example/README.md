# Example tenant

An invented tenant that ships with the product. It is what `docs/self-host/tenants.md` starts from, and CI renders it on every pull request.

Try it without installing anything:

```bash
VERA_TENANTS_ROOT=examples/tenants VERA_CLIENTS_DIR=/tmp/vera-credentials \
  node src/cli/bin/veractl.mjs render librechat --tenant example --out /tmp/vera-example
```

A real tenant lives in its own repository (the operator's), at `<VERA_TENANTS_ROOT>/<id>/`.
