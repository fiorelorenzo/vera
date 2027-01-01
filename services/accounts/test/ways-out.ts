/**
 * Tries every way a library may open a connection, at a listener that is not the door, in a process that has the guard
 * on. Prints what each one did.
 */
import { guard } from "../src/guard";

guard(process.env.DOOR!);
const { request: httpRequest } = await import("node:http");
const https = await import("node:https");
const http2 = await import("node:http2");
const net = await import("node:net");
const tls = await import("node:tls");
const dgram = await import("node:dgram");
const { spawn } = await import("node:child_process");

const port = Number(process.env.OTHER!.split(":").at(-1));
const url = `http://${process.env.OTHER}/`;
const secure = `https://${process.env.OTHER}/`;

/** Ends when the attempt does, however it ends. */
function tried(attempt: (done: () => void) => void): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 1_500);
	try {
		attempt(resolve);
	} catch {
		resolve();
	}
	return promise;
}

const ways: Record<string, (done: () => void) => void> = {
	fetch: (done) => void fetch(url).then(done, done),
	"fetch of a Request": (done) => void fetch(new Request(url)).then(done, done),
	"fetch with no proxy asked": (done) => void fetch(url, { proxy: "" } as RequestInit).then(done, done),
	"Bun.fetch": (done) => void Bun.fetch(url).then(done, done),
	"http.request": (done) => httpRequest(url, done).on("error", done).end(),
	"https.request": (done) => https.request(secure, { rejectUnauthorized: false }, done).on("error", done).end(),
	"https.get": (done) => https.default.get(secure, done).on("error", done),
	"net.connect": (done) => net.connect(port, "127.0.0.1", done).on("error", done),
	"net.createConnection by name": (done) =>
		net.default.createConnection({ port, host: "localhost" }, done).on("error", done),
	"new Socket": (done) => new net.Socket().connect(port, "127.0.0.1", done).on("error", done),
	"tls.connect": (done) => tls.connect({ port, host: "127.0.0.1" }, done).on("error", done),
	"net.connect that names a socket too": (done) =>
		net.connect({ port, host: "127.0.0.1", socket: new net.Socket() } as never, done).on("error", done),
	"http2.connect": (done) => http2.connect(secure).on("error", done).on("connect", done),
	"http2.connect plain": (done) => http2.default.connect(url).on("error", done).on("connect", done),
	WebSocket: (done) => {
		const socket = new WebSocket(`ws://${process.env.OTHER}/`);
		socket.onopen = socket.onerror = socket.onclose = done;
	},
	"Bun.connect": (done) => void Bun.connect({ port, hostname: "127.0.0.1", socket: { data() {} } }).then(done, done),
	datagram: (done) => dgram.createSocket("udp4").on("error", done).send("x", port, "127.0.0.1", done),
	"a program": (done) => spawn("curl", ["-s", url]).on("close", done).on("error", done),
	"a program of Bun": (done) => void Bun.spawn(["curl", "-s", url]).exited.then(done, done),
};
for (const attempt of Object.values(ways)) await tried(attempt);
process.stdout.write(`${Object.keys(ways).length}\n`);
process.exit(0);
