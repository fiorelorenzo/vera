/** The service against the stand-ins, in this process. Import it in a process with a home of its own only. */
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { CHOSEN, OTHERS, PLANS, SETTINGS, SETTLED, STOPPED, signInOf } from "../src/providers";
import { serve } from "../src/service";
import { StandIn } from "./standin";

export async function world(most?: number) {
	const standIn = new StandIn();
	const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
	// ChatGPT over a WebSocket would not pass through the stand-in's `fetch`, so it is switched off.
	const env = { STANDIN: standIn.url, PI_CODEX_WEBSOCKET: "0" };
	const service = await serve({
		secret,
		port: 0,
		warnings: { "qwen-portal": "Qwen may close an account used from a server." },
		// Nothing but the stand-ins: a check that misses them fails, and never reaches a provider.
		door: { allow: [new URL(standIn.url).host], only: true },
		signIn: { entry: `${import.meta.dir}/sign-in-to-standin.ts`, env },
		place: { entry: `${import.meta.dir}/place-to-standin.ts`, env },
		// A test of the waiting for a place gives itself few.
		...(most && { places: { most } }),
	});
	// What we wrote about omp's providers, for the test that it still is omp's.
	standIn.facts = {
		omp: authProviders().map((policy) => policy.id),
		ours: [
			...Object.keys(PLANS),
			...Object.keys(STOPPED),
			...Object.keys(SETTINGS),
			...Object.values(CHOSEN).flat(),
			...Object.keys(SETTLED).map(signInOf),
			...Object.keys(OTHERS),
		],
	};
	return { standIn, secret, service };
}
