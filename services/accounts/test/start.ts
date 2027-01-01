/** The service against the stand-ins, in this process. Import it in a process with a home of its own only. */
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { PLANS, SETTINGS, STOPPED } from "../src/providers";
import { serve } from "../src/service";
import { reroute, StandIn } from "./standin";

export function world() {
	const standIn = new StandIn();
	const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
	const upstream = reroute(standIn.url);
	const service = serve({
		secret,
		port: 0,
		upstream,
		warnings: { "qwen-portal": "Qwen may close an account used from a server." },
		signIn: {
			entry: `${import.meta.dir}/sign-in-to-standin.ts`,
			env: {
				STANDIN: standIn.url,
				PI_CODEX_WEBSOCKET: "0",
				HTTPS_PROXY: "http://127.0.0.1:9",
				NO_PROXY: "127.0.0.1,localhost",
			},
		},
	});
	// What we wrote about omp's providers, for the test that it still is omp's.
	standIn.facts = {
		omp: authProviders().map((policy) => policy.id),
		ours: [...Object.keys(PLANS), ...Object.keys(STOPPED), ...Object.keys(SETTINGS)],
	};
	return { standIn, secret, service };
}
