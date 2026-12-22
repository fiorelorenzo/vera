jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
const http = require('node:http');
const { pipeToUpstream, fetchAgain } = require('../relayPipe');

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** An upstream that drops the first `drops` requests without a byte, as a connection it had already closed does, and then answers. */
async function setup(drops = 1) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.method);
    if (seen.length <= drops) {
      return req.socket.destroy();
    }
    res.end('ok');
  });
  const origin = new URL(`http://127.0.0.1:${await listen(upstream)}`);
  const relay = http.createServer((req, res) => {
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body) => res.end(JSON.stringify(body));
    pipeToUpstream({ req, res, origin, path: '/', headers: {}, tag: 't', unavailableCode: 'GONE' });
  });
  const url = `http://127.0.0.1:${await listen(relay)}`;
  const close = () => {
    relay.close();
    upstream.close();
  };
  return { url, origin, seen, close };
}

describe('a connection cut before any answer', () => {
  it('is asked once more for a read, and only once', async () => {
    const once = await setup(1);
    const twice = await setup(2);
    try {
      await expect((await fetch(once.url)).text()).resolves.toBe('ok');
      expect((await fetch(twice.url)).status).toBe(502);
      expect(twice.seen).toHaveLength(2);
    } finally {
      once.close();
      twice.close();
    }
  });

  it('is not asked again for a write', async () => {
    const { url, seen, close } = await setup(1);
    try {
      expect((await fetch(url, { method: 'POST', body: 'x' })).status).toBe(502);
      expect(seen).toEqual(['POST']);
    } finally {
      close();
    }
  });

  it('is asked once more by fetchAgain', async () => {
    const { origin, seen, close } = await setup(1);
    try {
      await expect((await fetchAgain(origin, { method: 'POST' })).text()).resolves.toBe('ok');
      expect(seen).toHaveLength(2);
    } finally {
      close();
    }
  });
});
