/** The open source tool of Browser Use, in a container of its own. It gets the address of our Chromium and no account. */
export const harnessImage = "vera-next-harness";
export async function startHarness(name: string, chrome: string) {
	const env = ["BU_CDP_URL=" + chrome, "BROWSER_USE_OFFLINE=1", "BROWSER_USE_NO_UPDATE_CHECK=1", "BH_TAB_MARKER=0"].flatMap(e => ["-e", e]);
	const p = Bun.spawn(["docker", "run", "--rm", "-i", "--name", name, "--network", "host", "--memory", "600m", ...env, harnessImage, "browser-use", "--mcp"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
	const waiting = new Map<number, (v: any) => void>();
	let id = 0;
	(async () => {
		let rest = "";
		const decoder = new TextDecoder();
		for await (const chunk of p.stdout) {
			const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
			rest = lines.pop()!;
			for (const line of lines) if (line.startsWith("{")) { const m = JSON.parse(line); waiting.get(m.id)?.(m); }
		}
	})();
	const send = (m: object) => (p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`), p.stdin.flush());
	const ask = (method: string, params: object) => new Promise<any>((done, fail) => {
		const n = ++id;
		waiting.set(n, m => (m.error ? fail(new Error(m.error.message)) : done(m.result)));
		send({ id: n, method, params });
	});
	await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "trial", version: "1" } });
	send({ method: "notifications/initialized" });
	const { tools } = await ask("tools/list", {});
	return {
		tools: tools.filter((t: any) => /^browser_(exec|screenshot)$/.test(t.name)).map((t: any) => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
		run: async (name: string, args: object) => (await ask("tools/call", { name, arguments: args })).content,
		async stop() {
			p.stdin.end();
			await Promise.race([p.exited, Bun.sleep(3000)]);
			Bun.spawnSync(["docker", "rm", "-f", name], { stdout: "ignore", stderr: "ignore" });
		},
	};
}
