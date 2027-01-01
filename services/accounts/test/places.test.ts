import { expect, test } from "bun:test";
import { Places } from "../src/places";

test("one person takes only so many processes, and holds up nobody else", async () => {
	const places = new Places(
		{ door: "http://127.0.0.1:1", entry: `${import.meta.dir}/place-stub.ts` },
		{ most: 10, ofOnePerson: 2, waitMs: 3_000 },
	);
	const take = (account: string, person: string, signal = new AbortController().signal) =>
		places.take(account, person, signal);
	const work = await take("work", "sara");
	const home = await take("home", "sara");
	const gone = new AbortController();
	setTimeout(() => gone.abort(), 300);
	expect(await take("third", "sara", gone.signal)).toBeUndefined();

	// Sara's third is still in line when Luca comes, and an account of hers that runs takes more requests.
	const third = take("third", "sara");
	expect(await take("work", "sara")).toBeDefined();
	expect(await take("lucas", "luca")).toBeDefined();
	expect(places.size).toBe(3);

	// One of hers is done with: it ends, and the third starts in its place.
	home!.done();
	expect(await third).toBeDefined();
	expect(places.size).toBe(3);
	work!.done();
	places.close();
}, 30_000);
