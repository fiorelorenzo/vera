const http = require('node:http');
const https = require('node:https');
const { logger } = require('@librechat/data-schemas');

/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/machines.md ("Machines: pairing and the relay").
 *
 * What the relay that takes a key and no session uses (`routes/machinesRemote.js`): the request goes to
 * one upstream as bytes, and the answer comes back as it arrives, an event stream included. The caller builds the upstream headers
 * itself, so nothing of the incoming request travels unless it put it there. Every request goes on a connection of its own, its body
 * framed as it came: the relay is everyone's, and on a shared connection one person's unfinished request would take in the next one's.
 */

const UPSTREAM_TIMEOUT_MS = 300_000;

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

/** What a connection closed under a request looks like: from `http.request`, and as the cause of a failed `fetch`. */
const CUT_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);
const cutBeforeAnswer = (error) => CUT_CODES.has(error?.code) || CUT_CODES.has(error?.cause?.code);

/**
 * `fetch` for a call that may be made twice (a read, or a short lease): a connection cut before any answer, such as a kept-alive one the
 * other side had already closed, is asked once more. A write that may have been done must not go through here.
 */
async function fetchAgain(url, init) {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (!cutBeforeAnswer(error)) {
      throw error;
    }
    return fetch(url, init);
  }
}

/** The answer's headers without the hop-by-hop ones. */
function responseHeaders(upstream) {
  const headers = {};
  for (const [name, value] of Object.entries(upstream)) {
    if (!HOP_BY_HOP.has(name) && value !== undefined) {
      headers[name] = value;
    }
  }
  return headers;
}

/**
 * Sends `req` to `origin` (a URL) as `method` `path` with `headers`, and pipes the answer to `res`. An upstream that does not answer is a
 * 502 `{ code: unavailableCode }`; once the answer has begun, a failure ends the connection. A read (`GET`, `HEAD`) whose connection is cut
 * before any answer is sent once more.
 *
 * `maxBytes` caps the request's body: one that announces more is a 413 before anything is sent, and one that grows past it is cut off
 * from the upstream, read to its end and answered 413 (a connection closed on a caller still sending is reset, and the caller sees a
 * broken socket instead of the answer). One that goes on to twice the limit is answered and dropped. `watch` is `{ everyMs, alive }` for a relay whose caller can lose its right while a stream is open: `alive`
 * is asked every `everyMs` and, once it answers false, both sides of the relay are closed. A failing `alive` leaves the stream be.
 * @param {{ req: import('http').IncomingMessage, res: import('http').ServerResponse, origin: URL, path: string, headers: object, tag: string, unavailableCode: string, maxBytes?: number, watch?: { everyMs: number, alive: () => Promise<boolean> } }} options
 */
function pipeToUpstream({
  req,
  res,
  origin,
  path,
  headers,
  tag,
  unavailableCode,
  maxBytes,
  watch,
}) {
  const tooLarge = () => res.status(413).json({ code: 'BODY_TOO_LARGE' });
  if (maxBytes !== undefined && Number(req.headers['content-length']) > maxBytes) {
    return tooLarge();
  }
  /** The body's length is read one way only: a plain `chunked` or `Content-Length`. The parser already refuses both at once. */
  const coding = req.headers['transfer-encoding'];
  if (coding !== undefined && coding.trim().toLowerCase() !== 'chunked') {
    return res.status(400).json({ code: 'BAD_FRAMING' });
  }
  const transport = origin.protocol === 'https:' ? https : http;
  let answered = false;
  let cut = false;
  const read = req.method === 'GET' || req.method === 'HEAD';
  let again = read;
  const send = () => {
    const request = transport.request(
      {
        protocol: origin.protocol,
        hostname: origin.hostname,
        port: origin.port || undefined,
        method: req.method,
        path,
        headers: coding === undefined ? headers : { ...headers, 'transfer-encoding': 'chunked' },
        agent: false,
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (answer) => {
        answered = true;
        res.writeHead(answer.statusCode ?? 502, responseHeaders(answer.headers));
        res.flushHeaders();
        answer.pipe(res);
        answer.on('error', () => res.destroy());
      },
    );
    request.on('timeout', () => request.destroy(new Error('timed out')));
    request.on('error', (error) => {
      if (again && !cut && !answered && !res.destroyed && cutBeforeAnswer(error)) {
        again = false;
        upstream = send();
        upstream.end();
        return;
      }
      fail(error);
    });
    return request;
  };
  let upstream = send();
  const fail = (error) => {
    if (cut) {
      return;
    }
    logger.error(`[${tag}] the upstream did not answer: ${error.message}`);
    if (!answered && !res.headersSent) {
      res.status(502).json({ code: unavailableCode });
    } else {
      res.destroy();
    }
  };
  let timer;
  /** The caller hung up (an event stream it no longer reads): the relay goes too. */
  res.on('close', () => {
    clearInterval(timer);
    if (!res.writableEnded) {
      upstream.destroy();
    }
  });
  req.on('error', () => upstream.destroy());
  if (maxBytes !== undefined) {
    let received = 0;
    const refuse = () => {
      if (!res.headersSent) {
        res.setHeader('Connection', 'close');
        tooLarge();
      }
    };
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxBytes && !cut) {
        cut = true;
        req.unpipe(upstream);
        upstream.destroy();
        req.resume();
      }
      if (received > 2 * maxBytes && !res.headersSent) {
        refuse();
        res.on('finish', () => req.destroy());
      }
    });
    req.on('end', () => {
      if (cut) {
        refuse();
      }
    });
  }
  if (watch) {
    let asking = false;
    timer = setInterval(async () => {
      if (asking) {
        return;
      }
      asking = true;
      const alive = await Promise.resolve(watch.alive()).catch(() => true);
      asking = false;
      if (!alive) {
        clearInterval(timer);
        upstream.destroy();
        res.destroy();
      }
    }, watch.everyMs);
    timer.unref();
  }
  req.pipe(upstream);
  return undefined;
}

module.exports = { pipeToUpstream, fetchAgain };
