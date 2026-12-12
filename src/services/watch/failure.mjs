// A failed check, reduced to a fixed vocabulary. The watched server controls its status line,
// headers, redirect targets and body, and the reader's own error messages embed some of them (the
// Content-Type, the host a redirect named). A failure is posted as an assistant message and shown
// by `watch_list`, so none of that may travel with it: only the `kind` and a fixed sentence do.
export class FetchFailure extends Error {
  constructor(kind, message, status = undefined) {
    super(message);
    this.name = "FetchFailure";
    this.kind = kind;
    // The one number a sentence may carry: the status code, parsed by us, never the status line.
    if (status !== undefined) this.status = status;
  }
}

/** Anything not recognised is "network error": the reader's text is dropped, never forwarded. */
export function classifyFailure(error, { isBlocked = () => false } = {}) {
  if (error instanceof FetchFailure) return error;
  if (isBlocked(error)) return new FetchFailure("blocked", "the address is not one a watch may read");
  const text = String(error?.message ?? "");
  if (/^timed out after \d+ms$/.test(text)) return new FetchFailure("timeout", "the page took too long to answer");
  if (/^unsupported content type /.test(text)) return new FetchFailure("content-type", "the page is not text, JSON or XML");
  if (/^more than \d+ redirects$/.test(text)) return new FetchFailure("redirects", "the page redirected too many times");
  return new FetchFailure("network", "network error");
}
