/**
 * Shuts a process that runs omp's code so that the door is its only way out, whatever library opens the connection.
 * Call it before anything of omp is imported: its modules keep hold of `fetch` and the rest as they load.
 */
import childProcess from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";

const refuse = (): never => {
	throw new Error("this process only reaches out through the door of the account service");
};

export function guard(door: string): void {
	const { hostname, port } = new URL(door);
	// Libraries that look for a proxy find the door, and none finds an exception to it.
	for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) process.env[name] = door;
	delete process.env.NO_PROXY;
	delete process.env.no_proxy;

	const fetch = globalThis.fetch;
	const through = Object.assign(
		(input: string | URL | Request, init?: RequestInit) =>
			fetch(input, { ...init, proxy: door, unix: undefined } as RequestInit),
		{ preconnect: () => {} },
	) as typeof globalThis.fetch;
	// `Bun.fetch` cannot be replaced; it takes the door from the environment, as `fetch` would.
	globalThis.fetch = through;

	// A WebSocket takes no proxy from the environment, only as an option.
	const Socket = globalThis.WebSocket;
	globalThis.WebSocket = class extends Socket {
		constructor(url: string | URL, options?: unknown) {
			const given = typeof options === "string" || Array.isArray(options) ? { protocols: options } : options;
			super(url, { ...(given as object), proxy: door } as never);
		}
	};

	// `net`, `tls`, `http2` and the rest of Node's connections end here: only the door answers.
	const connect = net.Socket.prototype.connect as (...args: unknown[]) => net.Socket;
	net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
		// Node's own helpers pass their arguments already put together, as an array.
		const first = Array.isArray(args[0]) ? args[0][0] : args[0];
		const to = (
			typeof first === "object" && first ? first : { port: first, host: typeof args[1] === "string" ? args[1] : "" }
		) as { host?: string; port?: number | string; path?: string; socket?: object };
		// TLS over a socket that is open already, as inside a tunnel of the door, opens nothing.
		const wraps = to.socket && !to.host && !to.port && !to.path;
		if (!wraps && (to.path || to.host !== hostname || Number(to.port) !== Number(port))) refuse();
		return connect.apply(this, args);
	} as typeof net.Socket.prototype.connect;

	// No other way out either: raw sockets, datagrams, or a program of its own.
	Object.assign(Bun, { connect: refuse, udpSocket: refuse, spawn: refuse, spawnSync: refuse });
	dgram.createSocket = refuse;
	Object.assign(childProcess, {
		spawn: refuse,
		spawnSync: refuse,
		exec: refuse,
		execSync: refuse,
		execFile: refuse,
		execFileSync: refuse,
		fork: refuse,
	});
}
