#!/usr/bin/env node
// The worker's end of a screen handoff (LOR-248/LOR-249): a dispatched run that hits a login
// wall, a 2FA or one-time code, a CAPTCHA, or needs a confirmation it cannot give itself while
// driving an `chrome-profiles` profile runs HERE and blocks until the owner answers on his phone or the
// window expires. Same channel and the same box-wide ration as the assistant's own request
// (`escalation/handoff.mjs`, imported directly rather than over HTTP: a worker runs on this
// same box, unlike the assistant, which only reaches the escalation service from inside the
// LibreChat container). One open handoff at a time across the whole box, assistant and workers
// together: a worker's request is refused exactly like the assistant's would be if one is
// already open, with the same reason.
//
// Usage, from inside a dispatched worktree:
//   worker-handoff.mjs <profile> "<what it is for, what he is expected to do>"
//   worker-handoff.mjs <profile> "..." --timeout-min 20
//
// Exit codes: 0 resumed (his reply is on stdout), 2 refused or usage, 3 expired/blocked.
// A refusal or a timeout is not a licence to guess: leave the branch committed, say what is
// still unanswered (the same rule `worker-ask.mjs` states for its own timeout), and stop.

import { runByWorktree, chatTargetOf, runUserOf } from "./dispatch.mjs";
import { requestHandoff } from "../escalation/handoff.mjs";

const argv = process.argv.slice(2);
const flagStart = argv.findIndex((a) => a.startsWith("--"));
const positional = flagStart === -1 ? argv : argv.slice(0, flagStart);
const flagArgs = flagStart === -1 ? [] : argv.slice(flagStart);
const flag = (name, fallback = null) => {
  const i = flagArgs.indexOf(`--${name}`);
  return i >= 0 && flagArgs[i + 1] !== undefined ? flagArgs[i + 1] : fallback;
};

const profile = positional[0];
const reason = positional.slice(1).join(" ").trim();
if (!profile || !reason) {
  process.stderr.write(
    'usage: worker-handoff.mjs <profile> "<what it is for, what he is expected to do>" [--timeout-min N]\n',
  );
  process.exit(2);
}

const timeoutMin = Number(flag("timeout-min", "20"));

// The run is identified by where this process is standing, the same rule `worker-ask.mjs`
// uses: a worker always runs inside its own worktree, so the cwd is the one piece of identity
// it cannot get wrong.
const run = runByWorktree(process.cwd());
const requestedBy = run ? `worker:${run.identifier}` : "worker";
const conversationId = run ? chatTargetOf(run.identifier) : null;

const result = await requestHandoff({ profile, reason, requestedBy, timeoutMs: timeoutMin * 60_000, conversationId, userId: run ? runUserOf(run.identifier) : null });
if (!result.granted) {
  process.stderr.write(`handoff refused: ${result.reason}\n`);
  process.exit(2);
}
process.stderr.write(`handoff open on ${result.profile}, the owner was notified and opens the screen in the app\n`);

const outcome = await result.outcome;
if (outcome.resumed) {
  process.stdout.write(`${outcome.reply ?? ""}\n`);
  process.exit(0);
}
process.stderr.write(`handoff blocked: ${outcome.reason ?? "closed before he answered"}\n`);
process.exit(3);
