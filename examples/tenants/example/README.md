# Example tenant

An invented tenant that ships with the product. It is what `docs/tenants.md` starts from, and CI renders it on every pull request.

Try it without installing anything:

```bash
ASSISTANT_TENANTS_ROOT=examples/tenants ASSISTANT_CLIENTS_DIR=/tmp/assistant-credentials \
  node packages/cli/bin/assistant.mjs render librechat --tenant example --out /tmp/assistant-example
```

A real tenant lives in its own repository (the operator's), at `<ASSISTANT_TENANTS_ROOT>/<id>/`.
