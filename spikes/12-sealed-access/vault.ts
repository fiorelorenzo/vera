/** Where the packets are kept: sealed with a key for each person, kept apart from them. Nothing else of a site is on disk. */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Part } from "./packet";

/** What may be written in the open: no name of a page, no value, nothing of what a person did. */
export type Meta = { connected: string; parts: Part[]; via: boolean; folder: boolean; keepAll?: boolean; bytes: number; checks: Checked[] };
/** One day's check: in, out, a page that does not tell, or a site that could not be asked. */
export type Checked = { at: string; in: boolean | null | "failed"; bytes: number };
export type What = "packet" | "folder";

const named = (id: string) => {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`not a name: ${id}`);
	return id;
};
export class Vault {
	/** Set when everything has been removed: what still runs in this process may not write any of it again. */
	#removed = false;
	constructor(
		readonly home = process.env.VERA_SEALED_HOME ?? join(homedir(), ".local/state/vera-sealed-access"),
		readonly keys = process.env.VERA_SEALED_KEYS ?? join(homedir(), ".config/vera-sealed-access/keys"),
	) {}
	get #mark() {
		return createHash("sha256").update(this.home).digest("hex").slice(0, 8);
	}
	/** In memory, never on disk: a browser writes its folder here while it runs. */
	get ram() {
		return `/dev/shm/vera-sealed-${this.#mark}`;
	}
	get containers() {
		return `vera-sealed-${this.#mark}-`;
	}
	#alive() {
		if (this.#removed) throw new Error("everything was removed");
	}
	removed() {
		this.#removed = true;
	}
	/** Writes a file only this user reads, whole or not at all. */
	write(path: string, data: string | Buffer) {
		this.#alive();
		mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
		rmSync(`${path}.new`, { force: true });
		writeFileSync(`${path}.new`, data, { mode: 0o600, flag: "wx" });
		renameSync(`${path}.new`, path);
	}
	/** A new folder in memory for a browser. /dev/shm is everybody's: the place must be ours alone, or nothing goes there. */
	scratch() {
		this.#alive();
		mkdirSync(this.ram, { mode: 0o700, recursive: true });
		const place = lstatSync(this.ram);
		if (!place.isDirectory() || place.uid !== process.getuid!() || place.mode & 0o077) throw new Error(`${this.ram} is not a folder of this user alone`);
		const path = join(this.ram, randomBytes(6).toString("hex"));
		mkdirSync(path, { mode: 0o700 });
		return path;
	}
	/** The process that serves the page of this vault, if one does. */
	page() {
		const file = join(this.home, "page.pid");
		const pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
		return pid > 0 && pid !== process.pid && existsSync(`/proc/${pid}`) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("page.ts") ? pid : 0;
	}
	#file = (person: string, site: string, what: What | "meta") => join(this.home, "packets", named(person), `${named(site)}.${what}`);
	#key(person: string) {
		const path = join(this.keys, `${named(person)}.key`);
		if (!existsSync(path)) {
			this.#alive();
			mkdirSync(this.keys, { recursive: true, mode: 0o700 });
			// "wx": two at once do not make two keys.
			try {
				writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
			} catch {}
		}
		return readFileSync(path);
	}
	/** The person, the site and what it is are sealed with it: a file moved to another name does not open. */
	seal(person: string, site: string, what: What, data: Buffer) {
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.#key(person), iv).setAAD(Buffer.from(JSON.stringify([person, site, what])));
		const sealed = Buffer.concat([cipher.update(data), cipher.final()]);
		this.write(this.#file(person, site, what), Buffer.concat([iv, cipher.getAuthTag(), sealed]));
		return 28 + sealed.length;
	}
	unseal(person: string, site: string, what: What): Buffer | null {
		const path = this.#file(person, site, what);
		if (!existsSync(path)) return null;
		const sealed = readFileSync(path);
		// The whole tag or nothing: a cut file must not pass with a shorter one.
		const decipher = createDecipheriv("aes-256-gcm", this.#key(person), sealed.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(JSON.stringify([person, site, what]))).setAuthTag(sealed.subarray(12, 28));
		return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
	}
	path(person: string, site: string, what: What) {
		return this.#file(person, site, what);
	}
	meta(person: string, site: string): Meta | null {
		const path = this.#file(person, site, "meta");
		return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
	}
	note(person: string, site: string, meta: Meta) {
		this.write(this.#file(person, site, "meta"), JSON.stringify(meta));
	}
	remove(person: string, site: string) {
		for (const what of ["packet", "folder", "meta"] as const) rmSync(this.#file(person, site, what), { force: true });
	}
	list() {
		const root = join(this.home, "packets");
		if (!existsSync(root)) return [];
		return readdirSync(root).flatMap(person => readdirSync(join(root, person)).filter(f => f.endsWith(".meta")).map(f => ({ person, site: f.slice(0, -5) })));
	}
	/** Waits for its turn and returns how to give it back. Across processes too. */
	async hold(name: string) {
		this.#alive();
		const path = join(this.home, "locks", named(name));
		mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
		for (;;) {
			try {
				writeFileSync(path, String(process.pid), { flag: "wx" });
				return () => rmSync(path, { force: true });
			} catch {
				let holder = 0;
				try {
					holder = Number(readFileSync(path, "utf8"));
				} catch {}
				// Left by a process that is no more.
				if (holder && !existsSync(`/proc/${holder}`)) rmSync(path, { force: true });
				else await Bun.sleep(100);
			}
		}
	}
	/** A packet is lent to one at a time, who gives it back renewed before the next one has it. */
	async lend<T>(person: string, site: string, to: () => Promise<T>) {
		const back = await this.hold(`${named(person)}-${named(site)}`);
		try {
			return await to();
		} finally {
			back();
		}
	}
}
