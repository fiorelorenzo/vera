/**
 * Starts the account service in a process with a home of its own and nothing of the caller's environment, and takes
 * the home away with it: omp reads `.env` files and settings from a home as soon as it is imported, and what it writes
 * there (an id of the machine, its caches) is not to stay.
 *
 * VERA_ACCOUNTS_SECRET, the one the server has too, VERA_ACCOUNTS_PORT (8741) and VERA_ACCOUNTS_PROCESSES, how
 * many accounts' processes there may be at once (32). It listens on this machine only.
 */
import { ownHome } from "./home";

const secret = process.env.VERA_ACCOUNTS_SECRET ?? "";
if (secret.length < 32) {
	process.stderr.write("set VERA_ACCOUNTS_SECRET to 32 characters or more: openssl rand -base64 32\n");
	process.exit(2);
}
const port = process.env.VERA_ACCOUNTS_PORT ?? "8741";

await ownHome(`${import.meta.dir}/serve.ts`, {
	VERA_ACCOUNTS_SECRET: secret,
	VERA_ACCOUNTS_PORT: port,
	VERA_ACCOUNTS_PROCESSES: process.env.VERA_ACCOUNTS_PROCESSES ?? "",
});
