// LOR-516: `dispatch_create_issue` with `startNow` does two writes, file the issue and then start
// a worker on it. The second can be refused (the two-run cap, a reservation that fails) after
// the first has already happened. If that refusal failed the whole call, the model would retry
// and file a second issue for the same request. So the issue that exists is always returned, and
// a dispatch that did not happen is reported beside it, for the person to retry on that issue.
export function startAfterCreate(startNow, dispatch) {
  if (!startNow) return { dispatched: null };
  try {
    return { dispatched: dispatch() };
  } catch (e) {
    return { dispatched: null, dispatchError: String(e?.message ?? e) };
  }
}
