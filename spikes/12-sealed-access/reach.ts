/**
 * Opens each site of the person's list signed out, up to its sign-in page, five times, through the page itself on an
 * empty vault. `bun reach.ts`; a site's id as argument tries that one. Nothing is typed and nothing is kept.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listed } from "./list";

const scratch = mkdtempSync(join(tmpdir(), "sealed-reach-"));
const pictures = join(tmpdir(), "sealed-reach");
mkdirSync(pictures, { recursive: true, mode: 0o700 });
const env = { ...process.env, VERA_SEALED_HOME: join(scratch, "vault"), VERA_SEALED_KEYS: join(scratch, "keys"), VERA_SEALED_PORT: "0" };
const server = Bun.spawn(["bun", join(import.meta.dir, "page.ts")], { env, stdout: "pipe", stderr: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => (server.kill(), process.exit(1)));
let output = "";
const reading = (async () => {
	for await (const chunk of server.stdout) output += new TextDecoder().decode(chunk);
})();
while (!output.includes("The page is open")) {
	if (server.exitCode !== null) throw new Error(`the page did not start: ${output}`);
	await Bun.sleep(100);
}
const url = readFileSync(join(env.VERA_SEALED_HOME, "page.address"), "utf8").trim();
const origin = new URL(url).origin;
const ask = async (what: string, body?: object) => (await fetch(`${url}${what}`, body ? { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) } : {})).json() as Promise<any>;

let failed = 0;
for (const site of listed().filter(s => !process.argv[2] || s.id === process.argv[2])) {
	for (let n = 1; n <= 5; n++) {
		const began = Date.now();
		await ask("api/open", { site: site.id });
		let now = await ask("api/state");
		while (now.phase === "opening") (await Bun.sleep(300)), (now = await ask("api/state"));
		const opened = ((Date.now() - began) / 1000).toFixed(1);
		let shown = 0, last: Buffer | undefined;
		if (now.phase === "signing") {
			const screen = new WebSocket(`${url.replace("http", "ws")}screen`, { headers: { origin } } as any);
			screen.binaryType = "arraybuffer";
			screen.onopen = () => screen.send(JSON.stringify({ type: "size", h: 700 }));
			screen.onmessage = ({ data }) => {
				if (typeof data === "string") return;
				const picture = Buffer.from(data);
				// Number zero is the small picture of the whole page.
				if (picture.readUInt32BE(0)) (last = picture.subarray(8)), shown++, screen.send(JSON.stringify({ type: "got", n: picture.readUInt32BE(0) }));
			};
			// As long as a person would give it before touching: a site that leaves by itself has left by then.
			await Bun.sleep(12_000);
			now = await ask("api/state");
			screen.close();
		}
		const ok = now.phase === "signing" && !now.elsewhere && shown > 0;
		if (!ok) failed++;
		if (last) await Bun.write(join(pictures, `${site.id}-${n}.jpg`), last);
		console.log(`${ok ? "ok  " : "FAIL"} ${site.name} ${n}/5: ${now.phase === "signing" ? `open in ${opened} s, at ${now.at}${now.elsewhere ? `, LEFT BY ITSELF for ${now.elsewhere}` : ""}${shown ? "" : ", nothing to see"}` : `${now.phase} after ${opened} s: ${now.message}`}`);
		if (now.phase !== "idle") await ask("api/cancel", {});
		await Bun.sleep(1000);
	}
}
server.kill();
await server.exited;
await reading;
rmSync(scratch, { recursive: true, force: true });
if (failed) console.log(`\nWhat the page wrote:\n${output}`);
console.log(`${failed ? `${failed} openings failed` : "every opening reached its page"}; the last picture of each is in ${pictures}`);
process.exit(failed ? 1 : 0);
