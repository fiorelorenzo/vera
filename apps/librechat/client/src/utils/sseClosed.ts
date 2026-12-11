import { SSE } from 'sse.js';
import type { ReadyStateEvent } from 'sse.js';

/**
 * TENANT-ONLY (LOR-963). Calls `onClosed` when `sse` has closed, however it closed.
 *
 * `sse.js` reports a response the server ends normally as nothing at all: no `error`, no `abort`, only a `readystatechange` to
 * `CLOSED`. A hook that reconnects on `error` and `abort` alone therefore keeps its last state forever when the head ends a
 * subscription stream (it does so for an update's drain, `api/server/services/tenantStreams.js`). The same event also follows an
 * `error` or an `abort`, so a caller that listens to all three must reconnect at most once per stream.
 */
export function onSseClosed(sse: SSE, onClosed: () => void): void {
  sse.addEventListener('readystatechange', (event: ReadyStateEvent) => {
    if (event.readyState === SSE.CLOSED) {
      onClosed();
    }
  });
}
