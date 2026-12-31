/**
 * What the app does, on the device with the browser: when a sign-in page will send the browser back to
 * `localhost`, listen there, take the address and hand it to the service, which is somewhere else.
 */

/** The address a sign-in page sends the browser back to, when it names one. */
export function wayBack(authUrl: string): URL | undefined {
	const params = new URL(authUrl).searchParams;
	const back = params.get("redirect_uri") ?? params.get("callback_url");
	return back ? new URL(back) : undefined;
}

/** Undefined when there is nothing to listen for, or the port is taken: the person pastes the address instead. */
export function catchReturn(authUrl: string, forward: (address: string) => void): { stop(): void } | undefined {
	const back = wayBack(authUrl);
	if (back?.protocol !== "http:" || (back.hostname !== "localhost" && back.hostname !== "127.0.0.1")) return;
	const fetch = (request: Request) => {
		const url = new URL(request.url);
		if (url.pathname !== back.pathname) return new Response("not found", { status: 404 });
		forward(`${back.origin}${url.pathname}${url.search}`);
		return new Response("Signed in. Go back to the app.");
	};
	const port = Number(back.port);
	const servers: Bun.Server<undefined>[] = [];
	try {
		servers.push(Bun.serve({ hostname: "127.0.0.1", port, fetch }));
	} catch {
		return;
	}
	// A browser may try ::1 first for `localhost`; a machine without IPv6 has only the other.
	try {
		if (back.hostname === "localhost") servers.push(Bun.serve({ hostname: "::1", port, fetch }));
	} catch {}
	return {
		stop: () => {
			for (const server of servers) void server.stop();
		},
	};
}
