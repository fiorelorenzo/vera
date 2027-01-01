/**
 * The one way out of the account service: a proxy on this machine that every connection of omp's code goes through.
 * It resolves the name itself, refuses everything that is not a public address, and connects to the address it has
 * checked, so a name that changes its answer changes nothing. A redirect is a new connection, and is checked again.
 * It opens to who has its secret only: no other program of the machine tunnels through it.
 */

import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import net from "node:net";
import { networkInterfaces } from "node:os";

export type Door = { url: string; close(): void };

export type Rules = {
	/** In tests only: these `host:port` are let through as they are, as the stand-ins are on this machine. */
	allow?: string[];
	/** In tests only: nothing but `allow`, so that a check never reaches a provider. */
	only?: boolean;
	/** Told of every connection asked for, and why it was refused when it was. */
	heard?: (target: string, refused: string | undefined) => void;
};

/** Private, local and reserved networks: nothing there is a provider's. */
const inside = new net.BlockList();
for (const [network, bits] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
	// Azure's address for the platform itself, public by its number and reachable from inside only.
	["168.63.129.16", 32],
] as const)
	inside.addSubnet(network, bits, "ipv4");

/** Of IPv6 only the public unicast block is let through, less what is set apart within it. */
const global6 = new net.BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const special6 = new net.BlockList();
for (const [network, bits] of [
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
] as const)
	special6.addSubnet(network, bits, "ipv6");

/** Whether an address is somewhere on the internet, and not this machine or a network around it. */
export function isPublic(address: string): boolean {
	const family = net.isIP(address);
	if (!family) return false;
	const type = family === 4 ? "ipv4" : "ipv6";
	if (family === 4 ? inside.check(address, type) : !global6.check(address, type) || special6.check(address, type))
		return false;
	// This machine's own addresses, which may well be public ones.
	const own = new net.BlockList();
	for (const held of Object.values(networkInterfaces()).flat())
		if (held) own.addAddress(held.address.split("%")[0]!, held.family === "IPv4" ? "ipv4" : "ipv6");
	return !own.check(address, type);
}

const ANSWER = (status: string) => `HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`;

/** The longest head of a request to the door. */
const LONGEST_HEAD = 64 * 1024;

/** Where a connection may go: the checked addresses of a name, or why it may not. */
async function wayTo(host: string, port: number, rules: Rules): Promise<{ addresses: string[] } | { refused: string }> {
	if (rules.allow?.includes(`${host}:${port}`)) return { addresses: [host] };
	if (rules.only) return { refused: "a test reaches its stand-ins only" };
	const bare = host.replace(/^\[|\]$/g, "");
	let addresses: string[];
	try {
		addresses = net.isIP(bare) ? [bare] : (await lookup(bare, { all: true })).map((found) => found.address);
	} catch {
		return { refused: "the name does not resolve" };
	}
	// One private address among public ones is refused too: which one a later connection takes is not ours to say.
	if (!addresses.length || !addresses.every(isPublic)) return { refused: "not a public address" };
	return { addresses };
}

function reach(addresses: string[], port: number): Promise<net.Socket> {
	const [address, ...others] = addresses;
	const { promise, resolve, reject } = Promise.withResolvers<net.Socket>();
	const socket = net.connect({ host: address!, port });
	const failed = (error: Error) => {
		socket.destroy();
		if (others.length) resolve(reach(others, port));
		else reject(error);
	};
	socket.setTimeout(15_000, () => failed(new Error("timed out")));
	socket.once("error", failed);
	socket.once("connect", () => {
		socket.setTimeout(0);
		socket.off("error", failed);
		resolve(socket);
	});
	return promise;
}

const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest();

async function serve(client: net.Socket, head: string, rest: Buffer, rules: Rules, pass: Buffer): Promise<void> {
	const [line = "", ...headers] = head.split("\r\n");
	const given = headers.find((header) => /^proxy-authorization:/i.test(header))?.replace(/^[^:]*:\s*/, "");
	if (!timingSafeEqual(digest(given ?? ""), pass)) return void client.end(ANSWER("407 Proxy Authentication Required"));
	const [method = "", target = "", version = ""] = line.split(" ");
	const tunnel = method === "CONNECT";
	const url = URL.parse(tunnel ? `https://${target}` : target);
	// Only a tunnel leaves: nothing is said to a provider in the clear. Plain requests reach the stand-ins of tests.
	if (!url?.hostname || (!tunnel && url.protocol !== "http:")) return void client.end(ANSWER("400 Bad Request"));
	const port = Number(url.port || (tunnel ? 443 : 80));
	const named = `${url.hostname}:${port}`;
	const way =
		!tunnel && !rules.allow?.includes(named)
			? { refused: "only encrypted connections leave" }
			: await wayTo(url.hostname, port, rules);
	const refused = "refused" in way ? way.refused : undefined;
	rules.heard?.(named, refused);
	if (!("addresses" in way)) {
		process.stderr.write(`refused a connection to ${named}: ${refused}\n`);
		return void client.end(ANSWER("403 Forbidden"));
	}
	let there: net.Socket;
	try {
		there = await reach(way.addresses, port);
	} catch {
		return void client.end(ANSWER("502 Bad Gateway"));
	}
	client.on("error", () => there.destroy());
	there.on("error", () => client.destroy());
	client.on("close", () => there.destroy());
	// Ended, not destroyed: what is still on its way to the caller arrives.
	there.on("close", () => client.end());
	if (tunnel) client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
	else {
		// One request per connection, so that each one names where it goes.
		const kept = headers.filter((header) => !/^(proxy-authorization|(proxy-)?connection):/i.test(header));
		there.write(
			`${method} ${url.pathname}${url.search} ${version}\r\n${[...kept, "connection: close"].join("\r\n")}\r\n\r\n`,
		);
	}
	if (rest.length) there.write(rest);
	client.pipe(there);
	if (tunnel) there.pipe(client);
	// The answer says too that this connection is done with: a caller that kept it would send its next request here,
	// for the same server and unread by the door.
	else
		there.once("data", (first: Buffer) => {
			const line = first.indexOf("\r\n") + 2;
			client.write(first.subarray(0, line));
			client.write("connection: close\r\n");
			client.write(first.subarray(line));
			there.pipe(client);
		});
	client.resume();
}

export async function openDoor(rules: Rules = {}): Promise<Door> {
	const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
	const pass = digest(`Basic ${Buffer.from(`vera:${secret}`).toString("base64")}`);
	const open = new Set<net.Socket>();
	const server = net.createServer((client) => {
		open.add(client);
		client.on("close", () => open.delete(client));
		client.on("error", () => client.destroy());
		let seen = Buffer.alloc(0);
		const onData = (chunk: Buffer) => {
			seen = Buffer.concat([seen, chunk]);
			const end = seen.indexOf("\r\n\r\n");
			if (end < 0) {
				if (seen.length > LONGEST_HEAD) client.destroy();
				return;
			}
			client.off("data", onData);
			client.pause();
			void serve(client, seen.toString("latin1", 0, end), seen.subarray(end + 4), rules, pass);
		};
		client.on("data", onData);
	});
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const { port } = server.address() as net.AddressInfo;
	return {
		url: `http://vera:${secret}@127.0.0.1:${port}`,
		close: () => {
			server.close();
			for (const client of open) client.destroy();
		},
	};
}
