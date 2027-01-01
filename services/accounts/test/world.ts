/**
 * The service with stand-ins for every provider, for tests in another process: prints one JSON line with the address
 * of each and the secret, and runs until it is killed. What the stand-ins do is set and read at `/__control`.
 *
 * Everything runs in a process with a home of its own: omp reads `.env` files and settings from the home as soon as
 * it is imported.
 */
import { ownHome } from "../src/home";

if (!process.env.VERA_TEST_WORLD) {
	// The checks use stand-ins only: should a call miss them, it goes to a port where nobody listens. ChatGPT over a
	// WebSocket would not pass through the stand-in's `fetch`, so it is switched off.
	process.env.HTTPS_PROXY = "http://127.0.0.1:9";
	process.env.NO_PROXY = "127.0.0.1,localhost";
	await ownHome(import.meta.path, { VERA_TEST_WORLD: "1", PI_CODEX_WEBSOCKET: "0" });
} else {
	const { world } = await import("./start");
	const { service, standIn, secret } = world();
	process.stdout.write(
		`${JSON.stringify({ service: `http://127.0.0.1:${service.port}`, standIn: standIn.url, secret, home: process.env.HOME })}\n`,
	);
	// The test is gone.
	process.stdin.on("end", () => process.exit(0)).resume();
}
