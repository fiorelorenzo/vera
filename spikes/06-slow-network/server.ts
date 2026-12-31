/** Conversations as an ordered list of events, and a real shell. Everything the app needs passes through one socket. */
import { join } from "node:path";

export type Event = { n: number; talk: string; key?: string; who: "person" | "agent"; text: string };
type Phone = { talk: Set<string>; send(message: object): void };

export function serve() {
	const events: Event[] = [];
	const taken = new Map<string, number>();
	const phones = new Set<Phone>();
	const add = (e: Omit<Event, "n">) => {
		const event = { n: events.length + 1, ...e };
		events.push(event);
		for (const p of phones) p.send({ event });
		return event;
	};
	for (let i = 0; i < 2000; i++) add({ talk: `t${i % 20}`, who: i % 40 < 20 ? "person" : "agent", text: `Message ${i}, about ${"the spring catalogue and its forty-eight pages ".repeat(1 + (i % 4))}` });
	const shell = { output: "", start: 0, process: null as null | Bun.Subprocess, terminal: null as any };
	const listeners = new Set<(end: number) => void>();
	const terminal = () => {
		if (shell.process) return;
		shell.process = Bun.spawn(["bash", "--norc", "--noprofile"], {
			env: { PATH: process.env.PATH!, PS1: "$ ", TERM: "xterm", HOME: "/tmp" },
			terminal: {
				cols: 80,
				rows: 24,
				data(_: unknown, data: Uint8Array) {
					shell.output += new TextDecoder().decode(data);
					for (const l of listeners) l(shell.output.length);
				},
			},
		} as any);
		shell.terminal = (shell.process as any).terminal;
	};
	const page = Bun.file(join(import.meta.dir, "app.html"));
	let typed = 0;
	const server = Bun.serve<{ phone: Phone; off(): void }>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			const { pathname } = new URL(request.url);
			if (pathname === "/socket") return server.upgrade(request, { data: {} as any }) ? undefined : new Response("no", { status: 400 });
			return new Response(page, { headers: { "content-type": "text/html" } });
		},
		websocket: {
			perMessageDeflate: true,
			open(ws) {
				const phone: Phone = { talk: new Set(), send: m => void ws.send(JSON.stringify(m)) };
				ws.data = { phone, off() {} };
			},
			message(ws, raw) {
				const m = JSON.parse(String(raw));
				const { phone } = ws.data;
				if (m.hello !== undefined) {
					// Only what this phone has not seen, then everything new as it happens.
					const missed = events.slice(m.hello);
					// A new phone gets the open conversation first, to read while the rest arrives.
					if (missed.length > 200) phone.send({ recent: missed.filter(e => e.talk === m.talk).slice(-40) });
					for (let i = 0; i < missed.length; i += 100) phone.send({ events: missed.slice(i, i + 100) });
					phone.send({ ready: events.length });
					phones.add(phone);
				}
				if (m.send) {
					// The same message may come twice when the answer was lost on the way.
					if (!taken.has(m.send.key)) {
						taken.set(m.send.key, add({ talk: m.send.talk, key: m.send.key, who: "person", text: m.send.text }).n);
						setTimeout(() => add({ talk: m.send.talk, who: "agent", text: `Received: ${m.send.text}` }), 30);
					}
					phone.send({ taken: m.send.key, n: taken.get(m.send.key) });
				}
				if (m.terminal !== undefined) {
					terminal();
					const show = (from: number) => phone.send({ screen: shell.output.slice(from), end: shell.output.length, typed });
					let at = Math.min(m.terminal, shell.output.length);
					const more = (end: number) => (show(at), (at = end));
					ws.data.off();
					listeners.add(more);
					ws.data.off = () => listeners.delete(more);
					more(shell.output.length);
				}
				// Keys are numbered too: a part that came already is not typed again.
				if (m.keys && m.from <= typed) {
					const fresh = m.keys.slice(typed - m.from);
					typed += fresh.length;
					if (fresh) shell.terminal.write(fresh);
				}
			},
			close(ws) {
				phones.delete(ws.data.phone);
				ws.data.off();
			},
		},
	});
	return { server, events, stop: () => (shell.process?.kill(), server.stop(true)) };
}
