/** Starts a Chromium of our own and speaks to it. Only this side holds the connection. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function startChrome() {
	const profile = mkdtempSync(join(tmpdir(), "agent-browser-"));
	const flags = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-background-networking", "--disable-component-update", "--window-size=1200,887", "about:blank"];
	const p = Bun.spawn([process.env.CHROME_BIN ?? "google-chrome", ...flags], { stdout: "ignore", stderr: "pipe" });
	const clean = () => {
		p.kill("SIGKILL");
		try { rmSync(profile, { recursive: true, force: true }); } catch {}
	};
	// Also when the trial is stopped halfway.
	process.on("exit", clean);
	for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(1));
	let said = "";
	for await (const chunk of p.stderr) {
		said += new TextDecoder().decode(chunk);
		if (/DevTools listening on \S+\s/.test(said)) break;
	}
	const socket = said.match(/DevTools listening on (\S+)/)?.[1];
	if (!socket) throw new Error(`Chrome did not start: ${said.slice(-400)}`);
	return {
		socket,
		http: `http://${new URL(socket).host}`,
		async stop() {
			p.kill();
			await p.exited;
			rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
			process.off("exit", clean);
		},
	};
}

export class Cdp {
	#id = 0;
	#waiting = new Map<number, { done(v: any): void; fail(e: Error): void }>();
	on: (method: string, params: any, session: string) => void = () => {};
	private constructor(readonly ws: WebSocket) {
		ws.onmessage = ({ data }) => {
			const m = JSON.parse(String(data));
			if (!m.id) return this.on(m.method, m.params, m.sessionId ?? "");
			const w = this.#waiting.get(m.id);
			this.#waiting.delete(m.id);
			m.error ? w?.fail(new Error(m.error.message)) : w?.done(m.result);
		};
		ws.onclose = () => {
			for (const w of this.#waiting.values()) w.fail(new Error("the browser is gone"));
		};
	}
	static open(url: string) {
		const ws = new WebSocket(url);
		return new Promise<Cdp>((done, fail) => ((ws.onopen = () => done(new Cdp(ws))), (ws.onerror = () => fail(new Error("no browser")))));
	}
	send(method: string, params: object = {}, session = ""): Promise<any> {
		const id = ++this.#id;
		return new Promise((done, fail) => {
			this.#waiting.set(id, { done, fail });
			this.ws.send(JSON.stringify({ id, method, params, ...(session && { sessionId: session }) }));
		});
	}
}
