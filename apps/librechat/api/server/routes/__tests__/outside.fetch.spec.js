/**
 * Rule S8 (docs/outside-doors.md): the one fetch of the sign-in for apps, against a real HTTPS server on loopback with a
 * certificate made for this run. The resolver is the spec's; the rule for an address is the real one unless a case needs the
 * request to get as far as the server.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const dgram = require('node:dgram');
const dns = require('node:dns');
const { execFileSync } = require('node:child_process');
const { createGuardedFetch, isPublicAddress } = require('~/server/services/outside/guardedFetch');

const NAME = 'app.example';

let dir;
let server;
let port;
let ca;
let connections = 0;
let handler;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-fetch-'));
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'],
      ...['-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')],
      ...['-subj', `/CN=${NAME}`, '-addext', `subjectAltName=DNS:${NAME},IP:127.0.0.1`],
    ],
    { stdio: 'ignore' },
  );
  ca = fs.readFileSync(path.join(dir, 'cert.pem'));
  server = https.createServer(
    { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: ca },
    (req, res) => handler(req, res),
  );
  server.on('connection', () => connections++);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  connections = 0;
  handler = (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ host: req.headers.host, path: req.url }));
  };
});

/** A resolver as `dns.promises.Resolver` answers: one list a family, `ENODATA` for none. */
const answering = (addresses) => {
  const of = (v6) => async () => {
    const found = addresses.filter((address) => address.includes(':') === v6);
    if (found.length === 0) {
      throw Object.assign(new Error('queryA ENODATA'), { code: 'ENODATA' });
    }
    return found;
  };
  return { resolve4: of(false), resolve6: of(true), cancel: () => {} };
};
const resolvesTo = (...addresses) => jest.fn(() => answering(addresses));
/** A name server that never answers, until the query is cancelled. */
const hanging = (cancellable = true) => {
  let fail = () => {};
  const never = () =>
    new Promise((_resolve, reject) => {
      const before = fail;
      fail = () => (before(), reject(new Error('cancelled')));
    });
  return { resolve4: never, resolve6: never, cancel: () => cancellable && fail() };
};
/** A fetch that may reach the loopback server, to prove what happens once a connection is made. */
const toServer = (extra = {}) =>
  createGuardedFetch({
    resolver: resolvesTo('127.0.0.1'),
    port,
    isAllowed: () => true,
    tls: { ca },
    ...extra,
  });

describe('the address rule', () => {
  it('takes only public addresses, the IPv4 ones hidden in IPv6 included', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.8',
      '192.0.2.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.7',
      '203.0.113.9',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:8.8.8.8',
      '64:ff9b::7f00:1',
      '100::1',
      '2001::1',
      '2001:db8::1',
      '2002:7f00:1::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      'not-an-address',
    ]) {
      expect([address, isPublicAddress(address)]).toEqual([address, false]);
    }
    for (const address of [
      '1.1.1.1',
      '93.184.216.34',
      '2606:4700:4700::1111',
      '2a00:1450:4002::1',
    ]) {
      expect([address, isPublicAddress(address)]).toEqual([address, true]);
    }
  });
});

describe('the fetch', () => {
  it('opens no connection to a name that has any address inside', async () => {
    for (const addresses of [['127.0.0.1'], ['93.184.216.34', '10.0.0.5'], ['::1']]) {
      const fetch = createGuardedFetch({ resolver: resolvesTo(...addresses), port, tls: { ca } });
      await expect(fetch(`https://${NAME}:${port}/client.json`)).rejects.toThrow(/public address/);
    }
    const literal = createGuardedFetch({ resolver: resolvesTo('127.0.0.1'), port, tls: { ca } });
    await expect(literal(`https://127.0.0.1:${port}/client.json`)).rejects.toThrow(
      /public address/,
    );
    await expect(literal(`https://[::1]:${port}/client.json`)).rejects.toThrow(/public address/);
    await expect(literal(`https://localhost:${port}/client.json`)).rejects.toThrow(
      /public address/,
    );
    expect(connections).toBe(0);
  });

  it('refuses an address of this machine’s own interfaces, public or not', async () => {
    const spy = jest
      .spyOn(os, 'networkInterfaces')
      .mockReturnValue({ eth0: [{ address: '93.184.216.34' }] });
    const fetch = createGuardedFetch({ resolver: resolvesTo('93.184.216.34') });
    await expect(fetch(`https://${NAME}/client.json`)).rejects.toThrow(/public address/);
    spy.mockRestore();
  });

  it('connects to the address it checked, resolving the name once, with the name in the certificate check', async () => {
    let calls = 0;
    const resolver = jest.fn(() => answering([calls++ === 0 ? '127.0.0.1' : '10.0.0.5']));
    const response = await toServer({ resolver })(`https://${NAME}:${port}/client.json`);
    expect(await response.json()).toEqual({ host: `${NAME}:${port}`, path: '/client.json' });
    expect(resolver).toHaveBeenCalledTimes(1);
    await expect(toServer()(`https://other.example:${port}/client.json`)).rejects.toThrow(
      /altnames|certificate/i,
    );
  });

  it('fetches from port 443 only', async () => {
    const resolver = resolvesTo('127.0.0.1');
    const fetch = createGuardedFetch({ resolver, isAllowed: () => true, tls: { ca } });
    await expect(fetch(`https://${NAME}:${port}/client.json`)).rejects.toThrow(/443/);
    expect(resolver).not.toHaveBeenCalled();
    expect(connections).toBe(0);
  });

  it('asks a name server of its own, never the lookup the whole process shares', async () => {
    const shared = [jest.spyOn(dns, 'lookup'), jest.spyOn(dns.promises, 'lookup')];
    await createGuardedFetch({ timeoutMs: 500 })('https://nobody.invalid/client.json').catch(
      () => {},
    );
    for (const lookup of shared) {
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockRestore();
    }
  });

  it('gives up on a name server that does not answer', async () => {
    const silent = dgram.createSocket('udp4');
    await new Promise((resolve) => silent.bind(0, '127.0.0.1', resolve));
    const resolver = () => {
      const own = new dns.promises.Resolver({ timeout: 200, tries: 1 });
      own.setServers([`127.0.0.1:${silent.address().port}`]);
      return own;
    };
    try {
      const fetch = createGuardedFetch({ resolver, timeoutMs: 2000 });
      await expect(fetch(`https://${NAME}/client.json`)).rejects.toThrow(/no address|too long/);
    } finally {
      silent.close();
    }
  });

  it('runs only so many at once, and frees a place when one has really ended', async () => {
    let asked = 0;
    const resolver = () => (asked++ === 0 ? hanging() : answering(['127.0.0.1']));
    const fetch = toServer({ resolver, maxAtOnce: 1, timeoutMs: 300 });
    const url = `https://${NAME}:${port}/client.json`;
    const first = fetch(url);
    await expect(fetch(url)).rejects.toThrow(/at once/);
    await expect(first).rejects.toThrow(/too long/);
    expect((await fetch(url)).status).toBe(200);

    /* One that cannot be stopped keeps its place, whatever its caller was told. */
    const stuck = toServer({ resolver: () => hanging(false), maxAtOnce: 1, timeoutMs: 100 });
    await expect(stuck(url)).rejects.toThrow(/too long/);
    await expect(stuck(url)).rejects.toThrow(/at once/);
  });

  it('fetches nothing but plain https', async () => {
    for (const url of [`http://${NAME}:${port}/a`, `https://user:pass@${NAME}:${port}/a`]) {
      await expect(toServer()(url)).rejects.toThrow(/plain https/);
    }
    expect(connections).toBe(0);
  });

  it('follows no redirect and hands back its status', async () => {
    handler = (_req, res) => res.writeHead(302, { location: 'https://127.0.0.1/inside' }).end();
    const response = await toServer()(`https://${NAME}:${port}/client.json`);
    expect(response.status).toBe(302);
    expect(connections).toBe(1);
  });

  it('cuts off an answer that is too large or too slow', async () => {
    handler = (_req, res) => res.end('x'.repeat(2048));
    await expect(toServer({ maxBytes: 1024 })(`https://${NAME}:${port}/big`)).rejects.toThrow(
      /too large/,
    );
    handler = (_req, res) => res.write('{');
    await expect(toServer({ timeoutMs: 300 })(`https://${NAME}:${port}/slow`)).rejects.toThrow(
      /too long|abort/i,
    );
    const stuck = toServer({ timeoutMs: 300, resolver: () => hanging() });
    await expect(stuck(`https://${NAME}:${port}/dns`)).rejects.toThrow(/too long/);
  });

  it('keeps its own connection when a proxy is set for the process', async () => {
    const before = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
    process.env.NODE_USE_ENV_PROXY = '1';
    try {
      const response = await toServer()(`https://${NAME}:${port}/client.json`);
      expect(response.status).toBe(200);
    } finally {
      process.env.HTTPS_PROXY = before ?? '';
      delete process.env.NODE_USE_ENV_PROXY;
    }
  });
});
