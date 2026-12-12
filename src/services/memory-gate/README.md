# Memory Defense: every bank protected

Verified 2026-09-11 (LOR-212): `GET /v1/default/banks/<id>/config` returns
`memory_defense.enabled: true` for **every bank on the tenant**, eleven of them, not the nine
the issue was filed against. The owner's own bank already carried the policy from LOR-211; the API listing
also turned up one more bank, created after the 2026-09-10 measurement the issue was based
on, so it went through `apply-memory-defense.sh` alongside the nine named banks
(the per-project banks).
Re-measure before trusting a bank list: it drifts.

Run `apply-memory-defense.sh <bank>` for any bank that shows up unprotected later; it is
idempotent and refuses a name that is not in `GET /v1/default/banks` rather than silently
creating a tenth bank, which is what an unchecked `PATCH .../config` would do.

Redaction verified end to end on `omp-tmp`, not by reading config: a synchronous retain
(`POST .../memories`, `async: false`) carrying a fake `ghp_` token came back with
`original_text` and `chunk_text` both reading `...is [REDACTED:github_token] and...`, the raw
value never reached storage. The test document and its memory unit were deleted afterward;
`recall` and the bank's `stats` both confirm nothing of the test is left in `omp-tmp`.
