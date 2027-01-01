/**
 * The repeat check of the following days: each packet is opened once, in a fresh space, on one page, with nothing done
 * there. What is written down is whether the person is still in, and the size.
 */
import { listed } from "./list";
import { check, record } from "./open";
import type { Site } from "./packet";
import { Vault } from "./vault";

const DAY = 23 * 3600_000;

/** `all` also checks what was already checked today. */
export async function daily(vault: Vault, sites: Site[], all = false) {
	const done: { person: string; site: Site; signed: boolean | null | "failed"; bytes: number }[] = [];
	for (const { person, site: id } of vault.list()) {
		const site = sites.find(s => s.id === id);
		const meta = vault.meta(person, id);
		if (!site || !meta?.connected) continue;
		const last = meta.checks.findLast(c => c.at > meta.connected);
		// Once out it stays out until the person connects again: a dead access is not shown to the site day after day.
		if (last?.in === false || (!all && Date.now() - Date.parse(last?.at ?? meta.connected) < DAY)) continue;
		// A site that does not answer today does not stop the others, and is asked again tomorrow, not in an hour.
		await check(vault, person, site).then(
			got => done.push({ person, site, ...got }),
			e => {
				console.log(`${site.name}: not checked, ${e.message}`);
				record(vault, person, id, "failed");
				done.push({ person, site, signed: "failed", bytes: meta.bytes });
			},
		);
	}
	return done;
}

if (import.meta.main) {
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(1));
	const done = await daily(new Vault(), listed(), process.argv.includes("--all"));
	for (const d of done) console.log(`${d.site.name}: ${d.signed === "failed" ? "not checked" : d.signed === null ? "cannot tell" : d.signed ? "signed in" : "signed out"}, ${d.bytes} bytes`);
	if (!done.length) console.log("Nothing due. --all checks everything now.");
	process.exit(0);
}
