import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { isPublic, openDoor } from "../src/door";

/** A listener of this machine that counts who reaches it, and answers each with `answer`. */
async function listener(answer: string, host = "127.0.0.1") {
	const reached: string[] = [];
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.once("data", (data) => {
			reached.push(data.toString().split("\r\n")[0]!);
			socket.end(answer);
		});
	});
	const listening = Promise.withResolvers<void>();
	server.listen(0, host, listening.resolve);
	await listening.promise;
	const { port } = server.address() as net.AddressInfo;
	return { reached, at: `127.0.0.1:${port}`, port, server };
}
const OK = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok";

test("only public addresses are public", () => {
	const inside = [
		"127.0.0.1",
		"127.8.8.8",
		"10.0.0.4",
		"172.31.255.1",
		"192.168.1.1",
		"169.254.169.254",
		"168.63.129.16",
		"100.100.100.100",
		"0.0.0.0",
		"224.0.0.1",
		"::1",
		"::",
		"fe80::1",
		"fd00:ec2::254",
		"::ffff:127.0.0.1",
		"::ffff:10.0.0.1",
		"64:ff9b::7f00:1",
		"2002:7f00:1::",
		"2001:db8::1",
		...Object.values(networkInterfaces())
			.flat()
			.map((held) => held!.address.split("%")[0]!),
	];
	expect(inside.filter(isPublic)).toEqual([]);
	expect(["1.1.1.1", "93.184.215.14", "2606:4700::1111"].filter(isPublic)).toHaveLength(3);
});

test("the door refuses what is not public, by name or by number, and after a redirect", async () => {
	const private_ = await listener(OK);
	const heard: string[] = [];
	// A provider that sends the request on to somewhere inside.
	const provider = await listener(
		`HTTP/1.1 302 Found\r\nlocation: http://${private_.at}/secret\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`,
	);
	const door = await openDoor({
		allow: [provider.at],
		heard: (target, refused) => heard.push(`${target} ${refused ?? "ok"}`),
	});
	const through = (url: string) =>
		fetch(url, { proxy: door.url, signal: AbortSignal.timeout(5_000) } as RequestInit).then(
			(response) => response.status,
			() => "failed",
		);

	expect(await through(`http://${provider.at}/start`)).toBe(403);
	expect(provider.reached).toEqual(["GET /start HTTP/1.1"]);
	for (const url of [
		`http://localhost:${private_.port}/`,
		`https://127.0.0.1:${private_.port}/`,
		`https://localhost:${private_.port}/`,
		`https://[::1]:${private_.port}/`,
		"https://169.254.169.254/latest/meta-data/",
		"https://10.0.0.1/",
		"https://no-such-name.invalid/",
	])
		await through(url);
	expect(private_.reached).toEqual([]);
	expect(heard.filter((line) => line.endsWith(" ok"))).toEqual([`${provider.at} ok`]);
	door.close();
	private_.server.close();
	provider.server.close();
});

test("a process with the guard reaches nothing but the door", async () => {
	const other = await listener(OK);
	const knocked: string[] = [];
	const door = await openDoor({ heard: (target) => knocked.push(target) });
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/ways-out.ts`], {
		env: { DOOR: door.url, OTHER: other.at, PATH: process.env.PATH! },
		stdout: "pipe",
		stderr: "inherit",
	});
	const tried = await new Response(child.stdout).text();
	expect(Number(tried)).toBeGreaterThan(15);
	expect(other.reached).toEqual([]);
	// What asked for a proxy came to the door, which let nothing of it in.
	expect(knocked.length).toBeGreaterThan(3);
	door.close();
	other.server.close();
}, 60_000);

test("Cursor's HTTP/2, which opens its own connection, goes through the door too", async () => {
	const folder = mkdtempSync(`${tmpdir()}/door-h2-`);
	const made = Bun.spawnSync([
		...["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=api2.cursor.sh"],
		...["-addext", "subjectAltName=DNS:api2.cursor.sh", "-keyout", `${folder}/key`, "-out", `${folder}/cert`],
	]);
	expect(made.exitCode).toBe(0);
	const provider = http2.createSecureServer({
		key: readFileSync(`${folder}/key`),
		cert: readFileSync(`${folder}/cert`),
	});
	provider.on("stream", (stream: http2.ServerHttp2Stream) => {
		stream.respond({ ":status": 200 });
		stream.end("answered over h2");
	});
	const listening = Promise.withResolvers<void>();
	provider.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const { port } = provider.address() as net.AddressInfo;
	// Stands where the door stands, and takes Cursor's name to the server above.
	const asked: string[] = [];
	let head = "";
	const proxy = net.createServer((client) => {
		client.once("data", (data) => {
			head = data.toString();
			asked.push(head.split("\r\n")[0]!);
			const there = net.connect(port, "127.0.0.1", () => {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				client.pipe(there).pipe(client);
			});
		});
	});
	const ready = Promise.withResolvers<void>();
	proxy.listen(0, "127.0.0.1", ready.resolve);
	await ready.promise;
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/cursor-h2.ts`], {
		env: {
			DOOR: `http://vera:secret@127.0.0.1:${(proxy.address() as net.AddressInfo).port}`,
			NODE_EXTRA_CA_CERTS: `${folder}/cert`,
			PATH: process.env.PATH!,
		},
		stdout: "pipe",
		stderr: "inherit",
	});
	expect(await new Response(child.stdout).text()).toBe("answered over h2");
	expect(asked).toEqual(["CONNECT api2.cursor.sh:443 HTTP/1.1"]);
	// The door's secret goes with it.
	expect(head).toContain(`Proxy-Authorization: Basic ${btoa("vera:secret")}`);
	proxy.close();
	provider.close();
	rmSync(folder, { recursive: true });
}, 60_000);

test("the door opens to who has its secret only", async () => {
	const provider = await listener(OK);
	const door = await openDoor({ allow: [provider.at] });
	const { port } = new URL(door.url);
	const through = (proxy: string) =>
		fetch(`http://${provider.at}/`, { proxy, signal: AbortSignal.timeout(5_000) } as RequestInit).then(
			(response) => response.status,
			() => "failed",
		);
	expect(await through(`http://127.0.0.1:${port}`)).toBe(407);
	expect(await through(`http://vera:guessed@127.0.0.1:${port}`)).toBe(407);
	expect(provider.reached).toEqual([]);
	expect(await through(door.url)).toBe(200);
	door.close();
	provider.server.close();
});
