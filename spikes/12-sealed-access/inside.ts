/** Runs inside the container: a virtual screen, Chromium on it, the one way out, and the control channel turned into the container's input and output. */
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { gate } from "./gate";

const [debugging, invented, own, ...flags] = process.argv.slice(2);
const proxy = gate({ invented: Number(invented), own: own!.split(",") });
await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
// On the computer's own network, where the checks run, the port must be one nobody else has.
let port = Number(debugging);
if (!port) {
	const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	port = free.port;
	free.stop(true);
}
flags.push(`--proxy-server=http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
const env = { ...process.env, DISPLAY: ":99" };
if (!flags.includes("--headless=new")) {
	Bun.spawn(["Xvfb", ":99", "-screen", "0", "1280x1024x24", "-nolisten", "tcp"], { stdout: "ignore", stderr: "ignore" });
	while (!existsSync("/tmp/.X11-unix/X99")) await Bun.sleep(20);
}
// A port, not a pipe: with a pipe Chromium tells every page that it is automated. The port stays inside the container.
const chrome = Bun.spawn(["chromium", `--remote-debugging-port=${port}`, "--user-data-dir=/profile", ...flags, "about:blank"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
void chrome.exited.then(() => process.exit(0));
let url = "";
while (!url) {
	await Bun.sleep(30);
	url = await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json()).then((v: any) => v.webSocketDebuggerUrl).catch(() => "");
}
const socket = new WebSocket(url);
await new Promise(done => (socket.onopen = done));
socket.onmessage = ({ data }) => void process.stdout.write(`${data}\0`);
const text = new TextDecoder();
let rest = "";
for await (const chunk of Bun.stdin.stream()) {
	const parts = (rest + text.decode(chunk, { stream: true })).split("\0");
	rest = parts.pop()!;
	for (const message of parts) socket.send(message);
}
// Whoever held the browser is gone.
chrome.kill();
