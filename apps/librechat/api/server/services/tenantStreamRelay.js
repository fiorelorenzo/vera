/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * One signed-in tab's server-sent stream, relayed byte for byte from a loopback service of the host (the live browser
 * service, the escalation service) through the head, so the page never talks to the service and never holds its key. The
 * route supplies how the upstream is opened (`open`: it adds the key and the signed identity of the person); this holds what
 * every such relay shares: the abort when the page leaves, the keepalive, the registry that lets an update end the stream
 * (`tenantStreams`), and a JSON 502 when the service cannot be reached.
 */
const { logger } = require('@librechat/data-schemas');
const { trackStream } = require('~/server/services/tenantStreams');

const BEAT_MS = 20_000;

/**
 * @param {object} options
 * @param {(req: import('express').Request, signal: AbortSignal) => Promise<Response|null>} options.open - the upstream response, `null` when this deployment names no such service; rejects when it is unreachable
 * @param {string} options.what - the service in words, for the error a person's tools show ("the live browser service")
 * @param {string} options.label - the log prefix
 */
function relayStream({ open, what, label }) {
  return async (req, res) => {
    const controller = new AbortController();
    // The response's close, not the request's: a request with no body counts as closed once it has been
    // read, long before the person leaves.
    res.on('close', () => controller.abort());

    let response;
    try {
      response = await open(req, controller.signal);
    } catch (error) {
      if (error?.unidentified) {
        return res.status(401).json({ error: 'no signed identity' });
      }
      if (!controller.signal.aborted) {
        logger.error(`${label} the stream is unreachable`, error);
        res.status(502).json({ error: `${what} is unreachable` });
      }
      return undefined;
    }
    if (response == null) {
      return res.status(502).json({ error: `${what} is not configured` });
    }
    if (!response.ok || response.body == null) {
      controller.abort();
      logger.error(`${label} the stream answered ${response.status}`);
      return res.status(502).json({ error: `${what} refused the stream` });
    }
    if (controller.signal.aborted) {
      return undefined;
    }

    res.setHeader('Content-Encoding', 'identity');
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const flush = () => {
      if (typeof res.flush === 'function') {
        res.flush();
      }
    };
    // The service sends its own keepalive; this one only covers a service that goes quiet while it is
    // still connected, so a proxy in front does not close an idle stream.
    const beat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
        flush();
      }
    }, BEAT_MS);

    // The head ending the stream for an update (`tenantStreams`): the upstream read stops and the response ends in `finally`.
    trackStream(res, () => controller.abort());

    try {
      for await (const chunk of response.body) {
        if (res.writableEnded) {
          break;
        }
        res.write(chunk);
        flush();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        logger.error(`${label} the stream broke`, error);
      }
    } finally {
      clearInterval(beat);
      controller.abort();
      if (!res.writableEnded) {
        res.end();
      }
    }
    return undefined;
  };
}

module.exports = { relayStream };
