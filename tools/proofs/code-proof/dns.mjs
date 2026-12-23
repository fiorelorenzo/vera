// The name server of the code proof (tools/proofs/code-proof.mjs): the containers of a run are on the Docker default bridge, where no hosts file of ours
// reaches them, so the engine is told to ask this one. It answers the A records it is given, says "no such name" for every other, so nothing of a run can
// reach the world by a name, and says "no records" (not "no such name") for another type of a name it does have, which a resolver asking for AAAA needs.
import { createSocket } from "node:dgram";

const A = 1;
const IN = 1;
const FLAGS_ANSWER = 0x8180;
const FLAGS_NXDOMAIN = 0x8183;

/** The name of the question that starts at `at`, lower-cased, and where its type and class begin; null when the message is not one we read. */
function questionOf(message, at = 12) {
  const labels = [];
  let i = at;
  while (i < message.length) {
    const length = message[i];
    if (length === 0) return { name: labels.join(".").toLowerCase(), end: i + 1 };
    if (length > 63 || i + 1 + length > message.length) return null;
    labels.push(message.toString("latin1", i + 1, i + 1 + length));
    i += 1 + length;
  }
  return null;
}

/**
 * The answer to one query, or null for bytes that are no query of one question.
 *
 * @param {Buffer} query
 * @param {Record<string, string>} records - name to IPv4 address.
 */
export function answer(query, records) {
  if (query.length < 12 || query.readUInt16BE(4) !== 1) return null;
  const question = questionOf(query);
  if (!question || question.end + 4 > query.length) return null;
  const type = query.readUInt16BE(question.end);
  const asked = query.subarray(12, question.end + 4);
  const address = Object.hasOwn(records, question.name) ? records[question.name] : null;
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(address ? FLAGS_ANSWER : FLAGS_NXDOMAIN, 2);
  header.writeUInt16BE(1, 4);
  if (!address || type !== A) return Buffer.concat([header, asked]);
  header.writeUInt16BE(1, 6);
  // A pointer to the name in the question, then type, class, time to live and the four bytes of the address.
  const record = Buffer.alloc(16);
  record.writeUInt16BE(0xc00c, 0);
  record.writeUInt16BE(A, 2);
  record.writeUInt16BE(IN, 4);
  record.writeUInt32BE(5, 6);
  record.writeUInt16BE(4, 10);
  Buffer.from(address.split(".").map(Number)).copy(record, 12);
  return Buffer.concat([header, asked, record]);
}

export function serveDns(records, { port = 53, host = "0.0.0.0" } = {}) {
  const socket = createSocket("udp4");
  socket.on("message", (message, from) => {
    const reply = answer(message, records);
    if (reply) socket.send(reply, from.port, from.address);
  });
  socket.bind(port, host);
  return socket;
}
