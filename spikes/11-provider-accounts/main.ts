/**
 * `bun main.ts` runs every check, `bun main.ts table` writes the list of providers, `bun main.ts page` opens the
 * page to sign in to real providers.
 *
 * Everything runs again in a process with a home of its own and nothing of the caller's environment: omp reads
 * `.env` files and settings from the home as soon as it is imported, so nothing of omp is imported before this.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const what = process.argv[2] ?? "checks";
// `HOME` too: a `SPIKE_HOME` left in the caller's environment must not pass for a home of our own.
if (!process.env.SPIKE_HOME || process.env.HOME !== process.env.SPIKE_HOME) {
	const home = mkdtempSync(`${tmpdir()}/vera-accounts-`);
	const child = Bun.spawn([process.execPath, Bun.main, what], {
		cwd: home,
		env: {
			PATH: process.env.PATH!,
			HOME: home,
			SPIKE_HOME: home,
			// The homes of the sign-ins go inside it too, and with it.
			TMPDIR: home,
			...(process.env.OMP_BIN && { OMP_BIN: process.env.OMP_BIN }),
			...(process.env.PORT && { PORT: process.env.PORT }),
			// The checks use stand-ins only: should a call miss them, it goes to a port where nobody listens.
			// ChatGPT over a WebSocket would not pass through the stand-in's `fetch`, so it is switched off.
			...(what !== "page" && { HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost", PI_CODEX_WEBSOCKET: "0" }),
		},
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	// The child gets the signal too, being of the same group: wait for it and clean up.
	process.on("SIGINT", () => {});
	process.on("SIGTERM", () => child.kill());
	// The terminal was closed.
	process.on("SIGHUP", () => child.kill());
	await child.exited;
	rmSync(home, { recursive: true, force: true });
	process.exit(child.exitCode ?? 1);
}
if (what === "checks" || what === "table") await (await import("./checks")).main(what);
else if (what === "page") await (await import("./page")).main();
else {
	process.stderr.write("bun main.ts [checks | table | page]\n");
	process.exit(2);
}
