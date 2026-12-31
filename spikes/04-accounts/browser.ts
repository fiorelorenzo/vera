/** A real Chrome. Every person has a browser context and an authenticator of their own. */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class Browser {
	#serial = 0;
	#waiting = new Map<number, (message: any) => void>();
	private constructor(readonly socket: WebSocket, readonly process: Bun.Subprocess) {
		socket.onmessage = event => {
			const message = JSON.parse(event.data);
			this.#waiting.get(message.id)?.(message);
			this.#waiting.delete(message.id);
		};
	}
	static async open() {
		const dir = mkdtempSync(join(tmpdir(), "accounts-chrome-"));
		const chrome = Bun.spawn([process.env.CHROME_BIN ?? "google-chrome", "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run"], { stdout: "ignore", stderr: "ignore" });
		const file = join(dir, "DevToolsActivePort");
		// Chrome makes the file first and fills it a moment later.
		let port, path;
		for (let i = 0; i < 200 && !path; i++) {
			await Bun.sleep(50);
			if (existsSync(file)) [port, path] = readFileSync(file, "utf8").split("\n");
		}
		const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
		await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
		return new Browser(socket, chrome);
	}
	send(method: string, params: object = {}, sessionId?: string): Promise<any> {
		const id = ++this.#serial;
		this.socket.send(JSON.stringify({ id, method, params, sessionId }));
		return new Promise((resolve, reject) => this.#waiting.set(id, m => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result))));
	}
	async person(origin: string) {
		const { browserContextId } = await this.send("Target.createBrowserContext");
		const { targetId } = await this.send("Target.createTarget", { url: origin, browserContextId });
		const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
		await this.send("WebAuthn.enable", {}, sessionId);
		const options = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };
		const { authenticatorId } = await this.send("WebAuthn.addVirtualAuthenticator", { options }, sessionId);
		return new Page(this, origin, sessionId, browserContextId, authenticatorId);
	}
	close() {
		this.socket.close();
		this.process.kill();
	}
}
export type Reply = { status: number; body: any };

export class Page {
	constructor(readonly browser: Browser, readonly origin: string, readonly session: string, readonly context: string, readonly authenticator: string) {}
	async run(body: string): Promise<any> {
		for (let i = 0; ; i++) {
			const { result, exceptionDetails } = await this.browser.send("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true }, this.session);
			if (!exceptionDetails) return result.value;
			// The page may still be arriving.
			if (i > 20 || !/Failed to fetch|not focused/.test(exceptionDetails.exception?.description ?? "")) throw new Error(exceptionDetails.exception?.description);
			await Bun.sleep(100);
		}
	}
	call(method: string, path: string, body?: object): Promise<Reply> {
		const options = { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) };
		return this.run(`const r = await fetch(${JSON.stringify(path)}, ${JSON.stringify(options)}); return { status: r.status, body: await r.json() };`);
	}
	/** The two halves of a passkey, with the browser's own calls between them. */
	async #ceremony(path: string, body: object, kind: "create" | "get"): Promise<Reply> {
		const parse = kind === "create" ? "parseCreationOptionsFromJSON" : "parseRequestOptionsFromJSON";
		return this.run(`
			const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
			const first = await post(${JSON.stringify(path)}, ${JSON.stringify(body)});
			const options = await first.json();
			if (!first.ok) return { status: first.status, body: options };
			const publicKey = PublicKeyCredential.${parse}(options.publicKey);
			window.answer = (await navigator.credentials.${kind}({ publicKey })).toJSON();
			const second = await post(${JSON.stringify(`${path}/done`)}, window.answer);
			return { status: second.status, body: await second.json() };`);
	}
	newPasskey(body: { invite?: string; name?: string } = {}) {
		return this.#ceremony("/passkey/new", body, "create");
	}
	enter() {
		return this.#ceremony("/passkey/enter", {}, "get");
	}
	async visit(path: string) {
		await this.browser.send("Page.enable", {}, this.session);
		await this.browser.send("Page.navigate", { url: new URL(path, this.origin).href }, this.session);
		await Bun.sleep(600);
		return this.run("return { path: location.pathname, text: document.body.innerText };");
	}
	async cookies(): Promise<any[]> {
		return (await this.browser.send("Storage.getCookies", { browserContextId: this.context })).cookies;
	}
	forget() {
		return this.browser.send("Storage.clearCookies", { browserContextId: this.context });
	}
}
