/**
 * Opens a connection as omp opens Cursor's when a proxy is set, in a process that has the guard on, and prints what
 * the server at the other end of the door answered.
 */
import { guard } from "../src/guard";

guard(process.env.DOOR!);
const { default: http2 } = await import("node:http2");
const { connectProxiedSocket, getProxyForUrl } = await import("@oh-my-pi/pi-ai/utils/proxy");

const base = "https://api2.cursor.sh";
const socket = await connectProxiedSocket(getProxyForUrl("cursor", new URL(base))!, base, { timeoutMs: 5_000 });
const client = http2.connect(base, { createConnection: () => socket });
const request = client.request({ ":method": "POST", ":path": "/run" });
let body = "";
request.on("data", (chunk) => (body += chunk));
request.on("end", () => {
	process.stdout.write(body);
	process.exit(0);
});
request.end("asked");
