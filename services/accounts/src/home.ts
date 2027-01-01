/** A process of omp's code with a home that is its own and goes when it does. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

/**
 * What the child is given of this process's environment, besides what is named. No proxy of the server's is passed on:
 * the way out is the door, which has to see the name and the address of every connection.
 */
const PASSED = ["PATH", "SSL_CERT_FILE"];

/**
 * A home that goes with whoever made it. omp writes a request the provider refused, conversation and all, under its
 * logs whatever is said: a file in the place of that folder, and nothing can be written there.
 */
export function newHome(prefix: string): string {
	const home = mkdtempSync(`${tmpdir()}/${prefix}-`);
	mkdirSync(`${home}/.omp`);
	writeFileSync(`${home}/.omp/logs`, "", { mode: 0o400 });
	return home;
}

export function cleanEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
	const passed = PASSED.flatMap((name) => (process.env[name] ? [[name, process.env[name]] as const] : []));
	return {
		...Object.fromEntries(passed),
		HOME: home,
		TMPDIR: home,
		// Never take over the sign-in of a program installed on the server.
		PI_AUTH_NO_BORROW: "1",
		...extra,
	};
}

/** Runs `script` in such a process and ends with it. */
export async function ownHome(script: string, env: Record<string, string>): Promise<never> {
	const home = newHome("vera-accounts");
	const child = Bun.spawn([process.execPath, script], {
		cwd: home,
		env: cleanEnv(home, env),
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
	await child.exited;
	rmSync(home, { recursive: true, force: true });
	process.exit(child.exitCode ?? 1);
}
