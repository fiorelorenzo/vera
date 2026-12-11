---
name: verifying-on-conflict-dedupe
description: Use when writing or reviewing an `INSERT ... ON CONFLICT DO NOTHING` (or similar upsert) that relies on a partial unique index for dedupe, or when a test assertion on a retry or event counter flakes only under load.
metadata:
  audience: worker
---

# Verifying ON CONFLICT dedupe actually covers the state you think it does

## The trap

`INSERT ... ON CONFLICT DO NOTHING` reads like "skip a row that already exists". It only skips a row the
index still covers. A partial unique index such as

    UNIQUE (universe_id, entity_id) WHERE status = 'pending'

stops covering a row the moment that row leaves `pending`, so the same insert that was a no-op a second ago
succeeds and writes a duplicate. In one queue this meant the fan-out re-scheduled every entity whose job a
worker had already claimed: a second embedding call and a second upsert for work already under way, and a
test count that only moved under load.

The tell is a doc comment that describes the intent ("a pending row for this entity already indexes it, so
doing nothing is safe") next to a clause that cannot enforce it. The intent is about in-flight work; the index
is about one state.

## The rule

Read the index, not the comment, before trusting `ON CONFLICT DO NOTHING` for dedupe: `\d <table>` and check
the predicate's state list against the states the caller actually means to exclude. If the predicate covers
fewer states than the intent, the insert is not a no-op for a row that changed state after the index stopped
seeing it.

Fix by putting the real predicate in the statement itself (`WHERE NOT EXISTS (... AND status IN (...))`) and
keeping `ON CONFLICT` only as the atomic backstop for the narrow case the index does cover. This is usually
cheap: a queue's claim index normally leads with `status`, so the in-flight set is an index scan, not a
per-candidate lookup.

## The testing half

A counter written as `col = col + $n` counts events, not things. An assertion on it is an assertion about how
many retries happened, so it is a function of machine load even when every row it counts is correctly scoped
to the test's own fixture: ownership of the rows is not sufficient on its own to make the count deterministic.

Prefer an assertion on which rows were found (a set of ids) over one on how many. A set is immune to a
duplicate; that is why the sibling assertion built that way never flaked while the counter-based one did.
For proving the fix itself, see `skill://independent-reverification` (a regression test must flip, and an
assertion kept green by the index rather than the clause measures the index).
