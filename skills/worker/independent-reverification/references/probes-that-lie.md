# When your own instrument is the bug

Detail behind section 8 of `skill://independent-reverification`. Your probe is the least-reviewed code in
the run, and when it reports a negative it looks exactly like the system being broken.

## Shape 1: a resilience test the platform classifies as a deliberate action

Verifying that a container with `restart=unless-stopped` comes back, `docker kill` left it
`running=false restarts=0`, which reads as a broken restart policy. Docker records an API stop or kill as a
manual stop, so `unless-stopped` is correctly refusing to restart. The valid crash test is a signal the
platform did not mediate: SIGKILL the host-visible init from `docker inspect -f '{{.State.Pid}}'`, which
produced `restarts=1` on the same containers. Before believing a resilience failure, ask which of the two
you simulated.

## Shape 2: a verdict that contradicts the raw bytes printed beside it

Print the raw response next to every pass/fail so the contradiction is visible at all, then fix the probe
and re-run rather than reinterpreting the bytes by hand: a verdict read correctly by a human still ships a
probe that will lie next time. A protocol probe printed `LICENSE_MISMATCH: False` while its own hex dump
(`105a021803`) carried failure code 3, because the check compared against the frame's length prefix instead
of the message. The same probe then died on a longer input for a second reason in the same function, which
the first run could not have surfaced.

## Shape 3: a counting command that answers zero

A failing probe at least announces itself. A `grep -c` returning `0`, or a `diff` returning nothing, reads
as "the thing is absent" and is indistinguishable from "my pattern was wrong", so it silently becomes a
fact you act on. Measured in one session, five times:

- `grep -c "^| T12 "` reported `108`, because the unescaped `|` was read as alternation and `^` matched
  every line.
- `grep -c "skipIf(!process.env.DATABASE_URL)"` reported `0` for all 20 files while the harness's own
  `grep` found the gate in 8 of them, which nearly shipped a wrong claim about a repository convention.
- `git diff | grep -E '^\+'` reported no additions on a diff whose own `--stat` said six.
- A `curl` matrix built inside `$( )` with `\"` in the payload turned three refusal checks into
  `400 invalid_body`, which read as the route rejecting valid statuses when it was rejecting broken JSON.
- A `sudo -n bash -c "... /srv/runner-*/homes/$r/..."` printed "no entry" for both runners because
  the glob matched nothing (the directory had a different suffix) and one runner did have the entry being
  hunted. A check that cannot find its target reports healthy.

The two rules that would have caught every one:

- **Calibrate on a known positive.** Run the same command against an input you are certain matches. If that
  also returns zero, the instrument is broken, not the tree.
- **Prefer the structural tool over shell text tools** for anything load-bearing: the editor's grep, `awk`
  with an explicit field test, or a real parser. When a payload has quoting, put it in a file rather than
  nesting quotes inside command substitution. When a path has a glob, print the resolved path or use the
  literal.

## Shape 4: a supervised process that exits 0 on every failure

A supervisor's "exited, code 0" is a fact about the process and nothing about what it was asked to do.
Measured while authenticating a proxy against a subscription: the login helper printed
`Authentication timed out` on the first attempt and `State mismatch: expected 6a44183d..., got 60cd5fe2...`
on the third, both only to its own log, and the supervisor announced a clean exit each time. Two attempts
were wasted before the log was read. The same holds for `Result=success` from `systemctl show` on a
`Type=oneshot` unit whose script swallows its own failure.

- **Name the artifact, then check for it**: the credential file that should now exist, the row that should
  now be in the table, the port that should now answer.
- **Read the process log, not the exit line.**
- A script you write for a supervisor exits non-zero on the path that matters. A script somebody else wrote
  is assumed not to.

## Shape 5: an unparseable config is served as an empty one, and the app looks healthy

A generator wrote a `librechat.yaml` block by interpolating an Italian description into a single-quoted YAML
scalar, and the apostrophe in `prima l'evidenza` ended the scalar. The result was not a crash:

- `/health` answered 200, the UI loaded, and a conversation could be started.
- `GET /api/config` answered 200 with `modelSpecs.list` empty, so the picker was gone and
  `modelSpecs.enforce: true` went with it. The one guarantee the config existed to make was silently off.
- The only trace was one log line, `Config file YAML format is invalid: bad indentation of a mapping entry
  (166:81)`, which nobody reads while the page is rendering.

Three rules, in the order they would have caught it:

- **Serialise, never interpolate.** `JSON.stringify(value)` for a YAML scalar: YAML's double-quoted string
  is a superset of JSON's, so it is always valid and survives apostrophes, colons and newlines.
- **Parse before writing, with the consumer's own parser**, and refuse to write unless it parses and the
  list it was supposed to produce is non-empty. A gate that only checks syntax passes a file that parses to
  nothing.
- **Assert the effect, not the write.** Read back `/api/config` and count the specs: "the file on disk
  contains my block" and "the running app is enforcing it" are different claims.

The same shape applies to any config an app reads once at startup and treats as optional.

## Shape 6: an empty list from a live service is a warm-up, not an answer

`GET /api/mcp/tools` returned zero tools for a server that simultaneously reported
`connectionState: connected` and `authorizationState: authorized`, right after a restart. Nothing was
broken: for an OAuth server the tools hang off the per-user connection, and the tokens sit in the database
until something asks for them, so the list is empty until a `reinitialize` builds that connection. The
status fields describe the app-level handshake and say nothing about it. The generator reading that list to
decide which tools to mount would have written an agent with 11 of its 94 tools removed and printed
`updated ... 83 tools` as if it had succeeded.

- **Distinguish "empty" from "not ready".** A zero-length collection from a service that has just started
  is a retry, not a value. Reinitialise, back off, ask again.
- **Refuse to write on an empty read.** When a set is replaced rather than appended to, an empty source
  must abort the write. A destructive no-op is the failure that looks most like success.

The same shape hits any code that mirrors a remote list into a local one: a feed answering `[]` while a
cache warms, a directory listing before a mount finishes. `deleteAll(); insertAll(fetched)` with no guard on
`fetched.length` is the bug, and it reports success.

## Shape 7: a cost estimated from the wrong payload, off by 17x

An assistant was given 94 MCP tools after the cost was measured at "11,738 tokens of definitions". The real
number, reported by the app when the conversation broke, was 196,846 across the same tools, more than the
whole context window. Two errors multiplied:

- **The payload was not the thing being paid for.** The estimate summed a response carrying name and
  description. What reaches the model is name, description and the JSON schema of every parameter, and the
  schema is most of the bytes (`manage_event` is 18 tokens of prose and 1,221 of schema).
- **`length/4` is a prose ratio.** On dense JSON the ratio measured about 2 characters per token, and the
  vendor's accounting of tool definitions is larger again (the app multiplies its own count by a measured
  2.6 for one provider).

Take a cost estimate from the artifact that is actually transmitted, and confirm it against whatever the
consumer reports about itself; here the app printed a full budget breakdown on failure
(`instructionTokens`, `toolSchemaTokens`, `availableForMessages`). A follow-up showed the app's own number
was also wrong, by 3.19x in the other direction: it used a tokenizer that is not the vendor's. The
provider's `usage` field and the billing records agreed with each other and with nothing else. Two numbers
that disagree by 3x are not a rounding question: name which one decides behaviour (here the estimate, which
refuses to send) and which one is the money. When the honest number is unavailable, calibrate: divide the
consumer's total by yours on the same set to get a factor (5.31 here), use it for subsets, and say it is
calibrated, never present it as a measurement of the subset.

## Shape 8: the probe that never loaded, and the copy that would have replaced the tree

A throwaway reproduction was written to a temp directory and imported the module under test relatively:

```
node /tmp/repro.mjs      # import { Ledger } from "./src/ledger.js"
=> ERR_MODULE_NOT_FOUND: Cannot find module '/tmp/src/ledger.js'
```

Nothing about the tree was wrong. A relative specifier resolves against the script's own directory, not the
shell's cwd. The loud error is the cheap half; the expensive half is the plausible repair, copying the
source file next to the probe. That swap is silent and permanent: every later measurement describes a
snapshot taken before the edit, while printing values that look like they came from the tree.

A probe that imports the code under test belongs inside the tree it imports from, beside the module (or with
an absolute specifier), so the file it loads is the file you are editing. When a probe dies on resolution,
fix the probe's location, never by relocating the source. A second small version: `import { assert } from
"node:assert/strict"` is a `SyntaxError` (that module's export is default-only), which reads as a probe that
failed rather than one that could not start. Confirm the probe ran against the artifact you meant before
reading any verdict out of it.
