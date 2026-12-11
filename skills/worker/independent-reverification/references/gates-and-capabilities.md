# Gates, capabilities and controls

Detail behind sections 9 and 11 of `skill://independent-reverification`.

## When a gate tests a weaker neighbour of the property that matters

A guard that runs before an expensive or irreversible step earns its place only if it can fail for the
reasons that step can fail. The failure is not a missing check but a check that passes and is therefore
reassuring, which is worse than none.

Three gates in one release that added automated store submission. Each passed, and each passing was the
problem.

| The step needed | What the gate tested | What happened |
|---|---|---|
| a usable credential | the env var is non-empty | All four secrets were the literal string `-`. `gh secret set NAME --body -` sets that string: `--body` takes a value, and `gh` reads stdin only when `--body` is absent. The gate said "all four store credentials are present" and the run then died on `error:1E08010C:DECODER routines::unsupported`. |
| write access to the store's production track | it could open an edit, read the track, and discard the edit | A read-only grant permits exactly that. The release died later on `edits:commit` 403 `PERMISSION_DENIED`, by which time `--auto-submit` had already put the build live at 100% with a blank changelog: the outcome the gate existed to prevent. |
| read the CI status | the output of `gh api ... 2>/dev/null \|\| echo '[]'` | `gh` was not installed on that runner. A missing binary became the verdict "no CI run exists", and a commit whose CI was green was rejected. The gate was confidently wrong. |

### What to do instead

- **Credential present is not credential usable.** Make a real call with it, cheap, read-only and
  unmistakably specific: fetching the app and its listing locales proved the store key, and it is also what
  first caught the `-` secret.
- **Readable is not writable.** If the guarded step writes, the gate must write. The smallest harmless write
  on that store is committing an edit with nothing staged: it changes nothing and is the only probe that
  exercises `edits:commit`. Look for the equivalent no-op write on any other API before settling for a read.
- **Separate transport failure from content.** Check the HTTP status yourself and let an unreadable answer
  fail the gate loudly. Never let a fallback value stand in for an error: `|| echo '[]'` converts "I could
  not ask" into "the answer is none", and the two demand opposite actions.
- **Prefer a tool you have proved exists.** On an unfamiliar runner, `curl` and `jq` are a safer pair than a
  CLI you did not install. A gate ported from another project inherits that project's environment
  assumptions, which is how the `gh` case slipped through review: it was correct where it came from.
- **State the shell strictness.** A step that writes `set -uo pipefail` and relies on the runner's default
  `bash -e` behaves differently when the same block is run by hand, so a mid-step failure can hide during
  local testing. Write `set -euo pipefail`.

### Testing the gate itself

A gate is code, and the interesting cases are its failures. Drive the real block with a matrix of broken
inputs and assert the exit code rather than reading it and believing it:

```
OK  all four valid (must PASS)         exit=0
OK  every secret is the literal '-'    exit=1
OK  only the Apple key broken          exit=1
OK  only the Play key broken           exit=1
OK  a secret left empty                exit=1
OK  wrong issuer id                    exit=1
```

That matrix revealed the missing `-e`: with the Apple key broken the block printed the OpenSSL error and
still exited 0.

One honest limit worth writing down: the read-only-grant case was not synthesised, because that would mean
removing and restoring a live permission on someone else's store account, and a failed restore breaks the
next release. The probe calls the same endpoint that returned 403, so it covers that failure by
construction. Say so rather than implying a test that never ran.

## An engine's capability gate is not the control the user can reach

Whether the engine supports a mode and whether the UI offers it are two questions, decided in different
files, and the user only ever meets the second. Answer the first and report it as the answer, and you have
produced confident instructions for a menu entry that is not on the screen.

Measured once, asked whether a remote-desktop client can impose the controller's keyboard layout: the
engine gated the translate mode on `peer_version >= 1.2.0` with no platform restriction, so for a macOS
target the answer read as yes. The user's screenshot showed a menu offering map mode only. The filter lived
two layers out: the toolbar collapsed the list to map-only whenever the local input source was the Flutter
grab, and that state was itself pinned by a second module that forces the other input source when macOS
Input Monitoring is not granted. Three gates in series, and only the innermost one said yes. So trace
inward from the surface the user touches, not outward from the engine: when the claim is "the setting
exists", the artifact to grep is the code that draws the setting.

**Read the state, not a picture of the state.** The same screenshot had two radio buttons whose selection
could not be resolved by eye; the client's local config file settled it in one line
(`input-source = 'Input source 2'`), and its log then carried the user's already-failed attempt to change it
(`change_input_source, is_can_input_monitoring() false`): direct evidence of the blocker and of the fact
that the obvious remedy had been tried and had failed silently.

**The precondition an app checks is not the permission its syscall needs.** Reading the guard and reporting
it as the requirement ships a half instruction, and the missing half can fail silently. The client gated its
input source on `IOHIDCheckAccess` (macOS Input Monitoring), so that is what I told the user to grant. The
option then unlocked and the keyboard went dead in every mode, because the library next calls
`CGEventTapCreate` with `CGEventTapOption::Default`, an active tap, which macOS grants only to a process
trusted for Accessibility; Input Monitoring buys a listen-only tap. The client logged one `EventTapError`,
kept its "enabled" flag true, and the key handler then returned `handled` without sending anything, so both
input paths were off. When a guard names one permission, check what the guarded code actually calls.
