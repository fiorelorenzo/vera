/** Which sites a person connects is their own matter: the list is a file of theirs, outside the repository. */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Site } from "./packet";

export function listed(file = process.env.VERA_SEALED_SITES ?? join(homedir(), ".config/vera-sealed-access/sites.json")): Site[] {
	if (!existsSync(file)) throw new Error(`No list of sites: write ${file}, as the README shows.`);
	const sites: Site[] = JSON.parse(readFileSync(file, "utf8"));
	for (const s of sites) if (!/^[a-z0-9][a-z0-9-]*$/.test(s.id) || !s.name || !/^https?:$/.test(URL.parse(s.url)?.protocol ?? "") || !s.domains?.length) throw new Error(`${file}: ${s.id ?? s.name} needs id, name, url and domains`);
	return sites;
}
