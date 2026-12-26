/**
 * TENANT-ONLY. An SMTP server of the specs' own: plain SMTP on loopback with AUTH PLAIN and LOGIN, no TLS. It keeps what it was handed
 * and can turn recipients away, so a spec proves what left the head, as it left, without a mail service.
 */
const net = require('node:net');

/** Quoted-printable and base64 parts as their text, enough for what the head writes. */
function decodePart(part) {
  const [head, ...rest] = part.split('\r\n\r\n');
  const body = rest.join('\r\n\r\n');
  if (/content-transfer-encoding:\s*base64/i.test(head)) {
    return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  if (/content-transfer-encoding:\s*quoted-printable/i.test(head)) {
    const bytes = body
      .replace(/=\r\n/g, '')
      .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    return Buffer.from(bytes, 'latin1').toString('utf8');
  }
  return body;
}

/** The subject, the text and the HTML of a raw message. */
function readMessage(raw) {
  const unfolded = raw.split('\r\n\r\n')[0].replace(/\r\n[ \t]+/g, ' ');
  const subject = (/^subject:\s*(.*)$/im.exec(unfolded)?.[1] ?? '').replace(
    /=\?utf-8\?([bq])\?([^?]*)\?=\s*/gi,
    (_, encoding, value) =>
      encoding.toLowerCase() === 'b'
        ? Buffer.from(value, 'base64').toString('utf8')
        : Buffer.from(
            value
              .replace(/_/g, ' ')
              .replace(/=([0-9A-F]{2})/gi, (__, hex) => String.fromCharCode(parseInt(hex, 16))),
            'latin1',
          ).toString('utf8'),
  );
  const parts = raw.split(/\r\n--[^\r\n]+(?:\r\n|$)/);
  const of = (type) => {
    const part = parts.find((candidate) =>
      new RegExp(`^content-type:\\s*${type}`, 'im').test(candidate.split('\r\n\r\n')[0]),
    );
    return part ? decodePart(part) : '';
  };
  return { subject, text: of('text/plain'), html: of('text/html') };
}

/**
 * @param {{ user?: string, pass?: string, reject?: string[] }} [options] `user` and `pass` make authentication required; `reject` names
 *   recipients the server answers 550 for
 * @returns {Promise<{ port: number, messages: Array<{ from: string, to: string[], raw: string, subject: string, text: string, html: string }>,
 *   reject: Set<string>, close: () => Promise<void> }>}
 */
async function startSmtpServer({ user, pass, reject = [] } = {}) {
  const messages = [];
  const rejected = new Set(reject);
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setEncoding('latin1');
    const say = (line) => socket.write(`${line}\r\n`);
    let buffer = '';
    let data = null;
    let login = null;
    let authed = !user;
    let envelope = { from: '', to: [] };
    const decode = (value) => Buffer.from(value, 'base64').toString('utf8');
    const settle = (ok) => {
      authed = ok;
      say(ok ? '235 2.7.0 ok' : '535 5.7.8 bad credentials');
    };

    const command = (line) => {
      if (login) {
        login.push(decode(line));
        if (login.length === 1) return say('334 UGFzc3dvcmQ6');
        const [name, secret] = login;
        login = null;
        return settle(name === user && secret === pass);
      }
      const verb = line.split(' ')[0].toUpperCase();
      if (verb === 'EHLO' || verb === 'HELO') {
        return say(user ? '250-test\r\n250 AUTH PLAIN LOGIN' : '250 test');
      }
      if (/^AUTH PLAIN /i.test(line)) {
        const [, name, secret] = decode(line.slice(11)).split('\0');
        return settle(name === user && secret === pass);
      }
      if (/^AUTH LOGIN/i.test(line)) {
        const given = line.split(' ')[2];
        login = given ? [decode(given)] : [];
        return say(given ? '334 UGFzc3dvcmQ6' : '334 VXNlcm5hbWU6');
      }
      if (verb === 'MAIL') {
        if (!authed) return say('530 5.7.0 authentication required');
        envelope = { from: /<([^>]*)>/.exec(line)?.[1] ?? '', to: [] };
        return say('250 ok');
      }
      if (verb === 'RCPT') {
        const to = /<([^>]*)>/.exec(line)?.[1] ?? '';
        if (rejected.has(to)) return say('550 5.1.1 no such user');
        envelope.to.push(to);
        return say('250 ok');
      }
      if (verb === 'DATA') {
        data = [];
        return say('354 go ahead');
      }
      if (verb === 'QUIT') {
        say('221 bye');
        return socket.end();
      }
      if (verb === 'RSET' || verb === 'NOOP') return say('250 ok');
      return say('502 5.5.1 not implemented');
    };

    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data === null) {
          command(line);
        } else if (line === '.') {
          const raw = Buffer.from(data.join('\r\n'), 'latin1').toString('utf8');
          messages.push({ ...envelope, raw, ...readMessage(raw) });
          data = null;
          say('250 queued');
        } else {
          data.push(line.startsWith('.') ? line.slice(1) : line);
        }
      }
    });
    say('220 test ESMTP');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    messages,
    reject: rejected,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

module.exports = { startSmtpServer };
