const http = require('node:http');
const https = require('node:https');
const { logger } = require('@librechat/data-schemas');

/**
 * TENANT-ONLY. Never goes upstream: see docs/head/memory.md ("Memory keys and the remote memory path", "Machines: pairing and the relay").
 *
 * What the two relays that take a key and no session share (`routes/memoryRemote.js`, `routes/machinesRemote.js`): the request goes to
 * one upstream as bytes, and the answer comes back as it arrives, an event stream included. The caller builds the upstream headers
 * itself, so nothing of the incoming request travels unless it put it there.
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
 * 502 `{ code: unavailableCode }`; once the answer has begun, a failure ends the connection.
 *
 * `maxBytes` caps the request's body: one that announces more is a 413 before anything is sent, and one that grows past it is cut off
 * (413, upstream aborted). `watch` is `{ everyMs, alive }` for a relay whose caller can lose its right while a stream is open: `alive`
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
  const transport = origin.protocol === 'https:' ? https : http;
  let answered = false;
  let cut = false;
  const upstream = transport.request(
    {
      protocol: origin.protocol,
      hostname: origin.hostname,
      port: origin.port || undefined,
      method: req.method,
      path,
      headers,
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
  upstream.on('timeout', () => upstream.destroy(new Error('timed out')));
  upstream.on('error', fail);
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
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxBytes && !cut) {
        cut = true;
        req.unpipe(upstream);
        upstream.destroy();
        res.setHeader('Connection', 'close');
        tooLarge();
        res.on('finish', () => req.destroy());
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

module.exports = { HOP_BY_HOP, pipeToUpstream };
