/**
 * The only way out of the browser's container, for pages, workers and pasted addresses alike. It opens nothing on this
 * computer or on a private network: not by address, not through a name that leads there.
 */
import { lookup } from "node:dns/promises";
import { BlockList, connect, createServer, isIP, type Socket } from "node:net";

const PRIVATE = new BlockList();
// This host, the private and carrier networks (100.64/10 is also a tailnet), link-local, test, multicast and reserved.
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
// The same for the longer addresses, and those that carry a shorter one inside.
for (const [net, bits] of [["::", 96], ["64:ff9b::", 96], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]] as const) PRIVATE.addSubnet(net, bits, "ipv6");

export type Rules = {
	/** Where the invented sites of the checks listen, on this computer. Nothing else here opens. */
	invented?: number;
	/** The addresses of the computer itself, public ones too: it listens on them. */
	own?: string[];
	find?: (name: string) => Promise<{ address: string }[]>;
};
// A short address written the long way would slip past the computer's own, which are compared as written.
export const refused = (address: string, own: string[] = []) => PRIVATE.check(address, isIP(address) === 6 ? "ipv6" : "ipv4") || /^::ffff:/i.test(address) || own.includes(address);

/** The address to connect to, or nothing. It is the one that was looked at: the name is not asked a second time. */
export async function allowed(host: string, port: number, { invented, own = [], find = name => lookup(name, { all: true }) }: Rules) {
	const name = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
	const local = name === "localhost" || name.endsWith(".localhost");
	if (local && invented === port) return "127.0.0.1";
	if (local) return null;
	const found = isIP(name) ? [name] : (await find(name)).map(a => a.address);
	return found.length && !found.some(a => refused(a, own)) ? found[0]! : null;
}

const answer = (status: string, body = "") => `HTTP/1.1 ${status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`;
const NOT_HERE = `<!doctype html><meta charset="utf-8"><title>Indirizzo non permesso</title><p>Questo indirizzo è di una rete privata: da qui non si apre.</p>`;

/** A proxy for one browser. Each connection goes to one address, checked, and nowhere else. */
export function gate(rules: Rules) {
	return createServer(client => {
		let up: Socket | undefined, head = Buffer.alloc(0);
		client.on("error", () => {});
		client.on("close", () => up?.destroy());
		const read = async (chunk: Buffer) => {
			head = Buffer.concat([head, chunk]);
			const end = head.indexOf("\r\n\r\n");
			if (end < 0) return void (head.length > 65_536 && client.destroy());
			client.off("data", read);
			client.pause();
			const [first = "", ...headers] = head.subarray(0, end).toString("latin1").split("\r\n");
			const [method = "", target = ""] = first.split(" ");
			const tunnel = method === "CONNECT";
			const url = URL.parse(tunnel ? `http://${target}` : target);
			if (!url) return void client.end(answer("400 Bad Request"));
			const port = tunnel ? Number(target.slice(target.lastIndexOf(":") + 1)) : Number(url.port || 80);
			const address = await allowed(url.hostname, port, rules).catch(() => undefined);
			if (!address) return void client.end(address === null ? answer("403 Forbidden", NOT_HERE) : answer("502 Bad Gateway"));
			let connected = false;
			up = connect(port, address, () => {
				connected = true;
				if (tunnel) client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				// One request for each connection: a second one could be for somewhere else.
				else up!.write(`${[`${method} ${target.slice(target.indexOf("/", "http://".length))} HTTP/1.1`, ...headers.filter(h => !/^(proxy-connection|connection|keep-alive):/i.test(h)), "connection: close"].join("\r\n")}\r\n\r\n`, "latin1");
				up!.write(head.subarray(end + 4));
				client.pipe(up!);
				up!.pipe(client);
				client.resume();
			});
			up.on("error", () => (connected ? client.destroy() : client.end(answer("502 Bad Gateway"))));
		};
		client.on("data", read);
	});
}
