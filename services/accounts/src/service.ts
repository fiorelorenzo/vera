/**
 * The account service: what only omp's library knows, for `vera-server` and nobody else. It keeps nothing on disk and
 * runs no provider's code itself. Each sign-in and each account's calls run in a process of their own, which reaches
 * the providers only through the door.
 */
import { timingSafeEqual } from "node:crypto";
import { openDoor, type Rules } from "./door";
import { type Limits, Places, type Spawn } from "./places";
import { findWay, providers } from "./providers";
import { SignIn } from "./signins";

export type Options = {
	/** Only whoever sends it is served. */
	secret: string;
	port: number;
	/** How many processes of accounts, and for how long. */
	places?: Limits;
	/** In tests only: what the door lets through, and the processes sent to the stand-ins. */
	door?: Rules;
	signIn?: Spawn;
	place?: Spawn;
	/** In tests only: omp 19.9.1 warns of no sign-in a server can run, and the yes to a warning is still to be tried. */
	warnings?: Record<string, string>;
};

export type Service = {
	port: number;
	/** The processes of accounts there are now. */
	places(): number;
	close(): void;
};

/** Sign-ins at once: each is a process. */
const MOST_SIGN_INS = 16;
/** How long the end of a sign-in waits to be read. */
const KEPT_MS = 60_000;
/** What is done with an account's credential, in its own process. */
const OF_AN_ACCOUNT: Record<string, true> = { model: true, renew: true, usage: true, models: true };

const no = (status: number, error: string) => Response.json({ error }, { status });

export async function serve(options: Options): Promise<Service> {
	const door = await openDoor(options.door);
	const places = new Places({ ...options.place, door: door.url }, options.places);
	const signIns = new Map<string, SignIn>();
	const expected = new Bun.CryptoHasher("sha256").update(options.secret).digest();

	const allowed = (request: Request) => {
		const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
		return timingSafeEqual(new Bun.CryptoHasher("sha256").update(bearer).digest(), expected);
	};

	async function handle(request: Request): Promise<Response> {
		// A status no provider answers with, so that it is not taken for a refusal of the sign-in.
		if (!allowed(request)) return no(511, "not_vera");
		const url = new URL(request.url);
		const [, first = "", second] = url.pathname.split("/");
		if (first === "providers" && request.method === "GET") {
			const listed = providers();
			for (const way of listed.flatMap((p) => p.ways)) way.warning = options.warnings?.[way.id] ?? way.warning;
			return Response.json(listed);
		}
		if (first === "sign-ins") return signInRoute(request, second);
		if (request.method !== "POST" || !OF_AN_ACCOUNT[first]) return no(404, "unknown");
		return toPlace(request, url, first === "renew");
	}

	/**
	 * Passes the request on to the process of its account, and holds the place until the answer ends. A renewal may
	 * have reached the provider, which then has spent the old token: once passed on it runs to its end whoever stops
	 * waiting, and its place stays held meanwhile.
	 */
	async function toPlace(request: Request, url: URL, renewal: boolean): Promise<Response> {
		const account = request.headers.get("x-vera-account");
		const person = request.headers.get("x-vera-person");
		if (!account || !person) return no(400, "no_account");
		const place = await places.take(account, person, request.signal);
		if (!place) return no(503, "busy");
		// Gone while it waited: nothing was asked yet, and nothing is.
		if (request.signal.aborted) {
			place.done();
			return no(503, "busy");
		}
		// A caller that goes away ends the hold, whether or not the answer was being read.
		if (!renewal) request.signal.addEventListener("abort", place.done, { once: true });
		const headers = new Headers(request.headers);
		headers.set("authorization", `Bearer ${place.secret}`);
		headers.delete("host");
		let response: Response;
		try {
			response = await fetch(`${place.url}${url.pathname}${url.search}`, {
				method: "POST",
				headers,
				body: renewal ? await request.arrayBuffer() : request.body,
				signal: renewal ? null : request.signal,
				// A model may think for a long while before its next word.
				timeout: false,
			} as RequestInit);
			if (renewal) {
				const answer = await response.arrayBuffer();
				place.done();
				return new Response(answer, response);
			}
		} catch (error) {
			place.done();
			if (!request.signal.aborted) process.stderr.write(`an account's process did not answer: ${error}\n`);
			return no(502, "provider_failed");
		}
		if (!response.body) {
			place.done();
			return response;
		}
		const reader = response.body.getReader();
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const read = await reader.read();
					if (!read.done) return controller.enqueue(read.value);
					place.done();
					controller.close();
				} catch (error) {
					place.done();
					controller.error(error);
				}
			},
			async cancel(reason) {
				place.done();
				await reader.cancel(reason);
			},
		});
		return new Response(body, response);
	}

	async function signInRoute(request: Request, id: string | undefined): Promise<Response> {
		if (!id) {
			const { way } = (await request.json()) as { way: string };
			if (!findWay(way)) return no(404, "unknown");
			if ([...signIns.values()].filter((s) => s.state.status === "working").length >= MOST_SIGN_INS)
				return no(503, "busy");
			const started = crypto.randomUUID();
			const signIn = new SignIn(way, { ...options.signIn, door: door.url });
			signIns.set(started, signIn);
			void signIn.ended.then(() => setTimeout(() => signIns.delete(started), KEPT_MS).unref());
			return Response.json({ id: started });
		}
		const signIn = signIns.get(id);
		if (!signIn) return no(404, "unknown");
		if (request.method === "DELETE") {
			signIn.cancel();
			signIns.delete(id);
			return new Response(null, { status: 204 });
		}
		if (request.method === "POST") {
			const said = (await request.json()) as { answer?: string; paste?: string };
			if (said.answer !== undefined) signIn.answer(said.answer);
			else if (said.paste !== undefined) signIn.paste(said.paste);
			return new Response(null, { status: 204 });
		}
		const { state } = signIn;
		// The credential is handed over once.
		if (state.done) signIns.delete(id);
		return Response.json(state);
	}

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port,
		idleTimeout: 255,
		// An error says nothing of this machine.
		development: false,
		error: (error) => {
			process.stderr.write(`a request failed: ${error.name}\n`);
			return no(500, "failed");
		},
		fetch: handle,
	});
	return {
		port: server.port!,
		places: () => places.size,
		close: () => {
			void server.stop(true);
			places.close();
			for (const signIn of signIns.values()) signIn.cancel();
			door.close();
		},
	};
}
