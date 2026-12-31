/**
 * The accounts of each person, sealed with a key of their own.
 *
 * omp's store is SQLite and its methods are synchronous. It is kept in memory, and every change is written out as
 * one sealed file: no email, provider name or token is readable in a copy of the folder. omp's own sealing on
 * disk is not used: it seals the tokens of a row and leaves the email of the account beside them.
 */
import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";

function seal(key: Buffer, plain: Uint8Array, about: string): Buffer {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(about));
	return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** Fails on another key, another owner or a changed byte. */
function open(key: Buffer, sealed: Buffer, about: string): Buffer {
	const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12)).setAAD(Buffer.from(about));
	decipher.setAuthTag(sealed.subarray(-16));
	return Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
}

export class Vault {
	#people = new Map<string, Promise<AuthStorage>>();

	/** `master` is 32 bytes; in the product it stays in the cloud's key service. */
	constructor(
		private dir: string,
		private master: Buffer,
	) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}

	file(person: string): string {
		return `${this.dir}/${createHash("sha256").update(person).digest("hex")}.sealed`;
	}

	/** omp's credential storage holding this person's accounts and nobody else's. */
	of(person: string): Promise<AuthStorage> {
		let storage = this.#people.get(person);
		if (!storage) {
			storage = this.#load(person);
			this.#people.set(person, storage);
			storage.catch(() => this.#people.delete(person));
		}
		return storage;
	}

	async #load(person: string): Promise<AuthStorage> {
		const file = this.file(person);
		let key: Buffer;
		let wrapped: string;
		let db: Database;
		if (existsSync(file)) {
			const saved = JSON.parse(readFileSync(file, "utf8")) as { key: string; data: string };
			wrapped = saved.key;
			key = open(this.master, Buffer.from(wrapped, "base64"), person);
			db = Database.deserialize(open(key, Buffer.from(saved.data, "base64"), person));
		} else {
			key = randomBytes(32);
			wrapped = seal(this.master, key, person).toString("base64");
			db = new Database(":memory:");
		}
		const store = new SqliteAuthCredentialStore(db);
		const count = db.query<{ n: number }, []>("SELECT total_changes() AS n");
		let written = 0;
		const write = () => {
			const { n } = count.get()!;
			if (n === written) return;
			written = n;
			const data = seal(key, db.serialize(), person).toString("base64");
			writeFileSync(`${file}.new`, JSON.stringify({ key: wrapped, data }), { mode: 0o600, flush: true });
			renameSync(`${file}.new`, file);
		};
		// A rotated renewal token is on disk before anybody uses the access token that came with it.
		const saving = new Proxy(store, {
			get: (target, name) => {
				const value = Reflect.get(target, name, target);
				if (typeof value !== "function") return value;
				if (name === "close") return value.bind(target);
				return (...args: unknown[]) => {
					const result = value.apply(target, args);
					write();
					return result;
				};
			},
		});
		const storage = new AuthStorage(saving);
		await storage.credentials.reload();
		return storage;
	}

	/** Everything of one person, gone: without the file there is no key either. */
	async forget(person: string): Promise<void> {
		(await this.#people.get(person))?.close();
		this.#people.delete(person);
		rmSync(this.file(person), { force: true });
	}
}
