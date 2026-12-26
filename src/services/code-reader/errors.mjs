/** `code` is `not_found`, `paused` (with `reason`), `invalid`, `too_large`, `busy` or `unavailable`. */
export class CodeReaderError extends Error {
  constructor(code, message, reason) {
    super(message);
    this.name = "CodeReaderError";
    this.code = code;
    if (reason) this.reason = reason;
  }
}

/**
 * A git that did its job: it ended with one of the codes `ok` lists, or was stopped because enough had been read. One that was killed or
 * failed is an error, never an empty answer.
 */
export function complete(result, ok = [0]) {
  if (result.truncated || ok.includes(result.code)) return result;
  throw new CodeReaderError("unavailable", result.timedOut ? "reading the copy took too long" : "the copy could not be read");
}
