// One error class the CLI's own entry point (bin/assistant.mjs) catches specially: a `CliError`
// carries a message meant for a human's terminal, not a stack trace, and the exit code the
// caller should leave the process with. Anything else that throws (a real bug) still prints its
// stack, on purpose: swallowing that into a one-line message would hide what actually broke.
export class CliError extends Error {
  constructor(message, { exitCode = 1 } = {}) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}
