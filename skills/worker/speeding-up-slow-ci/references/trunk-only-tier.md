# A tier that only runs on the trunk is a hole in the local subset

Detail behind `skill://speeding-up-slow-ci`. Two-tier CI works only if the local covering subset is chosen
honestly, and the failure is not laziness: it is choosing the subset by name.

**Rule: when you change a shared constant, grep the codebase for its value, not for its name, and run every
file that matches.** Measured: changing a grace window from 7 to 14 days broke twelve test files that encoded
it as `10 * DAY_MS` or `7 * 24 * 60 * 60 * 1000`, all invisible to `grep GRACE_PERIOD_DAYS` and all obvious to
`grep '10 \* DAY_MS'`. The one file that did use the constant was the file already written against it, so it
could not fail, and it was the only one that got run. Two red trunk runs and two extra PRs to clear.

Two more of the same shape, both from the trunk-only tier:

- **A test that needs a credential the runner cannot hold is a script, not a test.** Three billing tests read
  a payment-provider test key from a file under the user's home directory through `homedir()`: green on the
  machine holding the key, `ENOENT` on the runner. Move the live call to a script somebody runs on purpose,
  assert against a committed recording of what it observed, and add a source scan over the test tree that
  fails on `homedir()`, `process.env.HOME`, a literal home-directory path or a known credential path. Strip comments
  before scanning, or the guard's own explanation trips it.
- **Work started by a test and not awaited by it fights the next file's `TRUNCATE`.** A route that ledgers
  usage after returning its `Response` is correct in production and a lock race in a suite: the insert holds a
  `RowShareLock` while the next file wants `AccessExclusiveLock`, and Postgres kills one (`40P01`), or the
  truncate wins and the insert fails its foreign key. Drain the stream or cancel and await; never retry the
  truncate.

Common thread: on the trunk-only tier a green PR check is not evidence. For a change to a write path, a shared
constant or a migration, run the full suite locally once before merging, and more than once when the failure
is a race.
