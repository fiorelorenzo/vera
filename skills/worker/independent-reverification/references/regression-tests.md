# Making a regression test flip, and the ablation that proves it

Detail behind section 6 of `skill://independent-reverification`. Read this before writing the test that is
supposed to defend a fix, and especially before writing one for a race.

## Ablate, do not revert, and never with git

Put the fix back to broken in the narrowest way that keeps the statement's shape: a predicate forced
false, a clause disabled. Run. Restore from a copy you made first.

Never restore with `git checkout --`, and never `git stash`. Both revert the whole file, so a probe script
ending in `git checkout -- <path>` silently destroys whatever else was uncommitted in that worktree,
including your own edits from ten minutes ago. The stash stack is additionally shared between worktrees of
one repository, and in a scratch checkout there may be no repository at all (`git stash push` exited 128
with "not a git repository" halfway through proving a test flipped). Commit before running any script that
writes tracked files.

## One clause at a time, and write down which assertion died

A fix with N clauses needs N mutations, and the output is a table: mutation, then the named assertion it
killed. Two failure modes only that table shows.

- **A clause no assertion covers** is decoration: the mutation passes, and you have shipped a condition
  nothing defends.
- **An assertion held green by a mechanism other than the one under test.** Distinct from a test that never
  entered the window: here the test does enter it, and something unrelated produces the same observation.

Place each assertion where only the clause under test can satisfy it, and let the mutation prove that.

Measured once, a fix with five clauses: deleting the watermark clause left its assertion green, because the
row the statement had just written was still `pending` and a partial unique index refused the duplicate
insert anyway. The assertion measured the index, not the clause. Asked again after settling that row, the
same assertion died on the same mutation. Two other clauses, a join predicate and a returned counter, had no
assertion at all until their mutations passed. Four of five discriminated on the first attempt, which is why
the fifth would not have been noticed without the table.

## A race test must assert the interleaving, not just the outcome

A race test has to enter the window it exists for, and usually cannot prove it did. A flag saying the hook
fired is not enough, because the hook can fire on a different pass than the one under test. Assert
something about the stale observation the write was made from.

Measured once: a double-scheduling race whose reproduction held a background pass inside a vector-store
`scroll` call failed with two rows before the fix and two rows after it, and looked like a correct failing
test both times. The enumeration returns early without scrolling at all when the collection does not exist,
so on a one-item fixture the first pass never reached the hook, and what got held was the harmless second
pass. Only diffing the failure detail across the ablation showed the fix changed nothing.

The previous author of the neighbouring test had hit the same trap and written it up in that test's own
comment, the cheaper way to learn it: read the existing test of the same shape before writing yours.

## An assertion that a call does not throw is not a test of what it does

A panel host's `update()` shipped as a silent no-op (it assigned onto a plain object where the framework
only reacts to a reactive one), and the single assertion covering it was
`expect(() => handle.update({...})).not.toThrow()`, which a no-op satisfies. Every state the feature had
arrived through that call, so the surface could never leave its first frame, and the suite stayed green for
months. The stand-in component the suite mounted rendered once, which made a re-render unobservable even in
principle.

A test whose subject is an effect asserts the effect. When the test double cannot express the behaviour
under test (a fake that renders once cannot show a re-render, a stub that records calls cannot show
ordering), the double is the defect: fix the harness so the real thing can be exercised.

## A value-equality suite is blind to identity bugs

Some defects change nothing about the values a function returns and everything about the identities.
`toEqual`, `toStrictEqual` and `assertEqual` cannot see them, so a file full of passing tests is not
evidence against this class.

The canonical shape is a React hook returning a fresh object each render. Every value assertion passes;
consumers that put it in a dependency array re-run their effect on every render, and if that effect
triggers a render the loop is unbounded. Measured once: a date-range hook returned
`fromUrl ?? readStoredRange() ?? currentBlock()`, three object literals, none memoised. Five tests asserted
the value with `toEqual` and all passed. One browser tab sent 59423 requests in an hour; the server
rate-limited 35087 of them and the rejections wrote 210 MB of error log in half an hour, which filled a
6.8 GB root disk and made an unrelated production deploy fail with `no space left on device`.

When the mechanism is identity, assert identity:

```js
const first = result.current.dateRange;
rerender();
expect(result.current.dateRange).toBe(first);        // stable while nothing moved
act(() => result.current.goToNext());
expect(result.current.dateRange).not.toBe(first);    // and not pinned by the memo
```

Both halves are needed: the first fails without memoisation, the second fails if the memo's dependencies
are wrong and freeze a stale value. Under ablation the first one is self-documenting, because the runner
volunteers the diagnosis (`If it should pass with deep equality, replace "toBe" with "toStrictEqual"`):
equal values, different identities.

The cache key of a parameterised query is load-bearing in the same invisible way. `queryKey:
["orderEvents"]` with the parameters missing returned correct-looking data in every test while letting
one customer's record be served for another. The ablation prints it plainly: `expected evt-for-cust-2 to
deeply equal evt-for-cust-1`.
