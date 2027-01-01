/**
 * The account service: what only omp's library knows, for `vera-server` and nobody else. It keeps nothing on disk and
 * runs no provider's code itself. Each sign-in and each person's model calls run in a process of their own, which
 * reaches the providers only through the door.
 */
import { timingSafeEqual } from "node:crypto";
import { openDoor, type Rules } from "./door";
import { type Limits, People, type Spawn } from "./people";
import { findWay, providers } from "./providers";
import { SignIn } from "./signins";

export type Options = {
	/** Only whoever sends it is served. */
	secret: string;
	port: number;
	/** How many processes of people, and for how long. */
	people?: Limits;
	/** In tests only: what the door lets through, and the processes sent to the stand-ins. */
	door?: Rules;
	signIn?: Spawn;
	person?: Spawn;
	/** In tests only: omp 19.9.1 warns of no sign-in a server can run, and the yes to a warning is still to be tried. */
	warnings?: Record<string, string>;
};

export type Service = {
	port: number;
	/** The processes of people there are now. */
	people(): number;
	close(): void;
};

/** Sign-ins at once: each is a process. */
const MOST_SIGN_INS = 16;
/** How long the end of a sign-in waits to be read. */
const KEPT_MS = 60_000;
/** What is done with a person's account, in their own process. */
const OF_A_PERSON: Record<string, true> = { model: true, renew: true, usage: true, models: true };

const no = (status: number, error: string) => Response.json({ error }, { status });

export async function serve(options: Options): Promise<Service> {
	const door = await openDoor(options.door);
	const people = new People({ ...options.person, door: door.url }, options.people);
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
		if (request.method !== "POST" || !OF_A_PERSON[first]) return no(404, "unknown");
		return toPerson(request, url);
	}

	/** Passes the request on to the process of the person it is of, and holds their place until the answer ends. */
	async function toPerson(request: Request, url: URL): Promise<Response> {
		const person = request.headers.get("x-vera-person");
		if (!person) return no(400, "no_person");
		const place = await people.take(person, request.signal);
		if (!place) return no(503, "busy");
		// A caller that goes away ends the hold, whether or not the answer was being read.
		request.signal.addEventListener("abort", place.done, { once: true });
		const headers = new Headers(request.headers);
		headers.set("authorization", `Bearer ${place.secret}`);
		headers.delete("host");
		let response: Response;
		try {
			response = await fetch(`${place.url}${url.pathname}${url.search}`, {
				method: "POST",
				headers,
				body: request.body,
				signal: request.signal,
				// A model may think for a long while before its next word.
				timeout: false,
			} as RequestInit);
		} catch (error) {
			place.done();
			if (!request.signal.aborted) process.stderr.write(`a person's process did not answer: ${error}\n`);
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
		people: () => people.size,
		close: () => {
			void server.stop(true);
			people.close();
			for (const signIn of signIns.values()) signIn.cancel();
			door.close();
		},
	};
}
