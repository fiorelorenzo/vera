/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, rule S8.
 *
 * The only way the sign-in for apps fetches anything. Anybody can ask to come in, so the address of an app's description is chosen by
 * a stranger and no list of hosts stands behind this: what protects the installation is here.
 *
 *   - `https` only, on port 443, `GET` only, no name or password in the address;
 *   - the name is asked of the name servers by a resolver of the fetch's own, never by the lookup every part of the head shares (its
 *     few threads would all wait on a name server that stays silent);
 *   - the name is resolved once, every address it has must be a public one, and the connection is made to one of the addresses that
 *     were checked (the name is never resolved a second time, so it cannot answer differently then);
 *   - an address of one of this machine's own interfaces is refused too: a service listening on every interface answers it locally;
 *   - a redirect is not followed (its status is handed back, and the caller refuses anything but 200);
 *   - the answer is cut off past a few KB, and the whole fetch, the name's lookup included, past a few seconds;
 *   - only a few run at once, and one more is refused: a place is free again when its fetch has really ended.
 *
 * It opens its own connection, so no proxy variable of the environment and no global agent or dispatcher changes where it goes. An
 * installation that reaches the internet only through a proxy gets a failed fetch, never an unchecked one.
 */
const dns = require('node:dns');
const os = require('node:os');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');

const TIMEOUT_MS = 5_000;
const HTTPS_PORT = 443;
const MAX_AT_ONCE = 8;
/** A name server that does not answer is given this long, once. */
const resolverOfItsOwn = () => new dns.promises.Resolver({ timeout: 2000, tries: 1 });
/** More than any description an app needs; the library cuts at its own, smaller limit for the ones it reads as descriptions. */
const MAX_BYTES = 64 * 1024;

/** Every IPv4 range that is not somebody's public address (RFC 6890 and the IANA special-purpose registry). */
const special = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) {
  special.addSubnet(address, prefix, 'ipv4');
}
/** IPv6 is public only inside global unicast, so loopback, link-local, unique-local, mapped and NAT64 addresses are all out. */
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['2620:4f:8000::', 48],
  ['3fff::', 20],
]) {
  special.addSubnet(address, prefix, 'ipv6');
}

/** Whether `address` is a public one: not private, loopback, link-local, shared, documentation, multicast or reserved. */
function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    return !special.check(address, 'ipv4');
  }
  if (family === 6) {
    return globalUnicast.check(address, 'ipv6') && !special.check(address, 'ipv6');
  }
  return false;
}

/** The addresses of this machine's own network interfaces. */
const ownAddresses = () =>
  new Set(
    Object.values(os.networkInterfaces())
      .flat()
      .map((each) => each.address),
  );

const refused = (why) =>
  Object.assign(new Error(`outside fetch refused: ${why}`), { code: 'ESSRF' });

/**
 * A `fetch` for the authorization server, as `(url, options) => Promise<Response>`. Of `options` only the headers are used: the
 * method is `GET`, redirects and the time limit are this function's own, and a dispatcher the caller adds is ignored.
 *
 * @param {{
 *   resolver?: () => Pick<import('node:dns').promises.Resolver, 'resolve4' | 'resolve6' | 'cancel'>,
 *   port?: number, isAllowed?: (address: string) => boolean,
 *   tls?: object, timeoutMs?: number, maxBytes?: number, maxAtOnce?: number,
 * }} [deps] what a spec replaces: the resolver, the port, the rule for an address, a certificate authority and the limits
 */
function createGuardedFetch({
  resolver = resolverOfItsOwn,
  port = HTTPS_PORT,
  isAllowed = (address) => isPublicAddress(address) && !ownAddresses().has(address),
  tls = {},
  timeoutMs = TIMEOUT_MS,
  maxBytes = MAX_BYTES,
  maxAtOnce = MAX_AT_ONCE,
} = {}) {
  let running = 0;

  /** The one address to connect to, after every address of the name passed. */
  async function resolve(host, names) {
    let addresses = [host];
    if (!isIP(host)) {
      const answers = await Promise.allSettled([names.resolve4(host), names.resolve6(host)]);
      addresses = answers.flatMap((each) => (each.status === 'fulfilled' ? each.value : []));
    }
    if (addresses.length === 0) {
      throw refused(`${host} has no address`);
    }
    if (addresses.some((address) => !isAllowed(address))) {
      throw refused(`${host} is not at a public address`);
    }
    return addresses[0];
  }
  function get(url, address, headers, signal) {
    return new Promise((done, fail) => {
      const family = isIP(address);
      const request = https.request(
        url,
        {
          method: 'GET',
          headers,
          signal,
          /** A connection of its own, never pooled and never through a proxy. */
          agent: new https.Agent({ keepAlive: false }),
          /** The checked address, whatever the name would answer now. An address in the URL itself is not looked up at all. */
          lookup: (_name, options, callback) =>
            options?.all ? callback(null, [{ address, family }]) : callback(null, address, family),
          ...tls,
        },
        (response) => {
          const chunks = [];
          let size = 0;
          response.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
              /* Failed here and now: `end` may already be queued and must not answer with what was read. */
              fail(refused('the answer is too large'));
              request.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', fail);
          response.on('end', () => {
            const status = response.statusCode ?? 502;
            const answer = new Headers();
            for (let i = 0; i < response.rawHeaders.length; i += 2) {
              answer.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
            }
            const empty = status === 204 || status === 205 || status === 304;
            done(new Response(empty ? null : Buffer.concat(chunks), { status, headers: answer }));
          });
        },
      );
      request.on('error', fail);
      /* Whatever way the connection went, this has answered by now or never will. */
      request.on('close', () => fail(refused('the connection closed')));
      request.end();
    });
  }

  return async function guardedFetch(input, options = {}) {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      throw refused('only a plain https address is fetched');
    }
    if (Number(url.port || HTTPS_PORT) !== port) {
      throw refused(`only port ${port} is fetched`);
    }
    if (running >= maxAtOnce) {
      throw refused('too many addresses are being fetched at once');
    }
    running += 1;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const names = resolver();
    const signal = AbortSignal.timeout(timeoutMs);
    let abort;
    const late = new Promise((_resolve, reject) => {
      abort = () => {
        names.cancel();
        reject(refused('the address took too long'));
      };
      signal.addEventListener('abort', abort, { once: true });
    });
    const work = (async () => {
      const address = await resolve(host, names);
      signal.throwIfAborted();
      const headers = Object.fromEntries(new Headers(options.headers));
      headers['accept-encoding'] = 'identity';
      return get(url, address, headers, signal);
    })();
    const ended = () => {
      running -= 1;
    };
    work.then(ended, ended);
    try {
      return await Promise.race([work, late]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
}

module.exports = { createGuardedFetch, isPublicAddress };
