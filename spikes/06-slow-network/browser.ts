/** A real Chrome, started for the trial. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
		const dir = mkdtempSync(join(tmpdir(), "slow-network-chrome-"));
		const chrome = Bun.spawn([process.env.CHROME_BIN ?? "google-chrome", "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run"], { stdout: "ignore", stderr: "ignore" });
		// However the trial ends, neither the browser nor its folder stays behind.
		process.on("exit", () => {
			chrome.kill("SIGKILL");
			try { rmSync(dir, { recursive: true, force: true }); } catch {}
		});
		for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(1));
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
	/** A phone, with a storage of its own that outlives its page. */
	async phone() {
		const { browserContextId } = await this.send("Target.createBrowserContext");
		return new Phone(this, browserContextId);
	}
	close() {
		this.socket.close();
		this.process.kill();
	}
}

export class Phone {
	session = "";
	#target = "";
	constructor(readonly browser: Browser, readonly context: string) {}
	/** Opens the app as if it had been closed: a new page, the same storage. */
	async open(url: string) {
		await this.shut();
		this.#target = (await this.browser.send("Target.createTarget", { url: "about:blank", browserContextId: this.context })).targetId;
		this.session = (await this.browser.send("Target.attachToTarget", { targetId: this.#target, flatten: true })).sessionId;
		const size = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
		await this.browser.send("Emulation.setDeviceMetricsOverride", size, this.session);
		await this.browser.send("Page.navigate", { url }, this.session);
	}
	async shut() {
		if (this.#target) await this.browser.send("Target.closeTarget", { targetId: this.#target });
		this.#target = "";
	}
	async run(body: string): Promise<any> {
		const { result, exceptionDetails } = await this.browser.send("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true }, this.session);
		if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
		return result.value;
	}
	async until(condition: string, seconds = 30) {
		const end = Date.now() + seconds * 1000;
		while (!(await this.run(`return !!(${condition})`).catch(() => false))) {
			if (Date.now() > end) throw new Error(`never: ${condition}`);
			await Bun.sleep(30);
		}
	}
	key(text: string) {
		return this.browser.send("Input.dispatchKeyEvent", text === "Enter" ? { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" } : text === "Backspace" ? { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 } : { type: "keyDown", key: text, text }, this.session);
	}
}
