jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
const http = require('node:http');
const net = require('node:net');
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

describe('two people on one relay', () => {
  /** An upstream that keeps every byte of every connection, answers each `GET` it sees and keeps the connection open. */
  async function recorder() {
    const connections = [];
    const sockets = new Set();
    const server = net.createServer((socket) => {
      const index = connections.push('') - 1;
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        connections[index] += chunk.toString('latin1');
        if (/^GET \//m.test(chunk.toString('latin1'))) {
          socket.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok');
        }
      });
    });
    const port = await listen(server);
    const close = () => {
      sockets.forEach((socket) => socket.destroy());
      server.close();
    };
    return { port, connections, close };
  }

  it('sends each request on a connection of its own, its body framed as it came', async () => {
    const upstream = await recorder();
    const origin = new URL(`http://127.0.0.1:${upstream.port}`);
    const relay = http.createServer((req, res) => {
      pipeToUpstream({
        req,
        res,
        origin,
        path: req.url,
        headers: { authorization: `Bearer ${req.headers['x-person']}` },
        tag: 't',
        unavailableCode: 'GONE',
      });
    });
    const port = await listen(relay);
    const unfinished = 'POST /collect HTTP/1.1\r\nHost: x\r\nContent-Length: 4000\r\n\r\n';
    const chunked = `${unfinished.length.toString(16)}\r\n${unfinished}\r\n0\r\n\r\n`;
    const first = net.connect(port, '127.0.0.1');
    try {
      await new Promise((resolve) => {
        first.once('data', resolve);
        first.write(
          `GET /mine HTTP/1.1\r\nHost: x\r\nx-person: a\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`,
        );
      });
      const second = await fetch(`http://127.0.0.1:${port}/theirs`, {
        headers: { 'x-person': 'b' },
      });
      await expect(second.text()).resolves.toBe('ok');

      expect(upstream.connections).toHaveLength(2);
      const [mine, theirs] = upstream.connections;
      expect(mine).not.toContain('Bearer b');
      expect(mine.toLowerCase()).toContain('transfer-encoding: chunked');
      expect(mine.endsWith(`\r\n\r\n${chunked}`)).toBe(true);
      expect(theirs.startsWith('GET /theirs ')).toBe(true);
    } finally {
      first.destroy();
      relay.close();
      upstream.close();
    }
  });
});
