import {
	type Asked,
	attachFile,
	type ConversationId,
	type Draft,
	detachFile,
	dismiss,
	type FileRef,
	type Limits,
	moveFiles,
	refillFiles,
	setDraft,
} from "@vera/client";

/** The field that starts a new conversation is `null`. */
export type Field = ConversationId | null;

/** A file in a field. It has no `ref` while the core is taking it in. */
export type Attached = {
	key: string;
	name: string;
	bytes: number;
	picture: boolean;
	pdf: boolean;
	ref?: FileRef | undefined;
	/** What its thumbnail is drawn from, when the page has it. */
	url?: string | undefined;
};

/** What could not be attached, for the field to say before anything is sent. */
export type LeftOut = { large: string[]; many: boolean; unread: string[] };

const NONE: readonly Attached[] = [];

const pictured = (media: string) => media !== "pdf" && media !== "other";

const known = (ref: FileRef, url?: string): Attached => ({
	key: ref.id,
	name: ref.name,
	bytes: ref.bytes,
	picture: pictured(ref.media),
	pdf: ref.media === "pdf",
	ref,
	url,
});

/**
 * What is in every field, the only place the page keeps it: a field draws from here, so that it is filled at once and
 * two views of it never disagree. Each change is handed to the core, so that closing the app loses nothing.
 */
export class Drafts {
	private readonly texts: Map<Field, string>;
	private readonly attached = new Map<Field, readonly Attached[]>();
	/** Files are taken in one at a time for each field, so that they keep the order they came in. */
	private readonly taking = new Map<Field, Promise<void>>();
	private keys = 0;
	private readonly sending = new Set<Field>();
	/** Fields whose words are on their way, out or back in: one thing at a time, each over before the next begins. */
	private readonly moving = new Map<Field, Promise<void>>();
	/** What has been taken back, which is not taken again by a second press before the screen has caught up. */
	private readonly taken = new Set<string>();
	/** Fields whose last send did not keep the words, until something else is done in them. */
	private readonly unkept = new Set<Field>();
	/** Fields whose text the core could not save. */
	private readonly failed = new Set<Field>();
	private readonly listeners = new Set<() => void>();

	/** `changed` hears which fields have something in them, when that changes. */
	constructor(
		kept: readonly Draft[],
		private readonly changed: (fields: ReadonlySet<Field>) => void,
	) {
		this.texts = new Map(kept.filter((draft) => draft.text).map((draft) => [draft.conversation, draft.text]));
		for (const draft of kept) {
			if (draft.files.length)
				this.attached.set(
					draft.conversation,
					draft.files.map((ref) => known(ref)),
				);
		}
		changed(this.filled());
	}

	/** The files of a field, the same list until it changes. */
	files(field: Field): readonly Attached[] {
		return this.attached.get(field) ?? NONE;
	}

	/** Takes files into a field, and says which it does not take. Resolves once each is kept, or is not. */
	attach(field: Field, files: Iterable<File>, limits: Limits): { out: LeftOut; done: Promise<void> } {
		const out: LeftOut = { large: [], many: false, unread: [] };
		let done = this.taking.get(field) ?? Promise.resolve();
		for (const file of files) {
			if (file.size > limits.file) {
				out.large.push(file.name);
				continue;
			}
			if (this.files(field).length >= limits.files) {
				out.many = true;
				continue;
			}
			const key = `taking-${this.keys++}`;
			const picture = file.type.startsWith("image/");
			const url = picture ? URL.createObjectURL(file) : undefined;
			const name = file.name || "file";
			const pdf = file.type === "application/pdf";
			this.show(field, [...this.files(field), { key, name, bytes: file.size, picture, pdf, url }]);
			done = done.then(async () => {
				let ref: FileRef;
				try {
					ref = await attachFile(field, name, new Uint8Array(await file.arrayBuffer()));
				} catch {
					out.unread.push(name);
					this.drop(field, key);
					return;
				}
				// Taken away while it was being taken in.
				if (!this.files(field).some((one) => one.key === key)) return detachFile(ref.id).catch(() => {});
				this.show(
					field,
					this.files(field).map((one) => (one.key === key ? { ...known(ref, url), key } : one)),
				);
			});
		}
		this.taking.set(field, done);
		return { out, done };
	}

	/** The cross of a file. */
	detach(field: Field, key: string): void {
		const ref = this.files(field).find((one) => one.key === key)?.ref;
		this.drop(field, key);
		// One that stays in the core is shown again when the app next starts.
		if (ref) detachFile(ref.id).catch(() => {});
	}

	/** The files of one field go to another, after what is there. */
	async move(from: Field, to: Field): Promise<void> {
		const files = this.files(from);
		if (!files.length) return;
		await moveFiles(from, to);
		this.show(to, [...this.files(to), ...files]);
		this.show(from, NONE);
	}

	private drop(field: Field, key: string) {
		const gone = this.files(field).find((one) => one.key === key);
		if (!gone) return;
		if (gone.url) URL.revokeObjectURL(gone.url);
		this.show(
			field,
			this.files(field).filter((one) => one !== gone),
		);
	}

	private show(field: Field, files: readonly Attached[]) {
		const had = this.holds(field);
		if (files.length) this.attached.set(field, files);
		else this.attached.delete(field);
		if (had !== this.holds(field)) this.changed(this.filled());
		this.tell();
	}

	private holds(field: Field): boolean {
		return this.texts.has(field) || this.attached.has(field);
	}

	private readonly stuck = new Map<Field, string>();

	private filled(): Set<Field> {
		return new Set([...this.texts.keys(), ...this.attached.keys()]);
	}

	/** Hears every change of what follows. */
	readonly subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	};

	read(field: Field): string {
		return this.texts.get(field) ?? "";
	}

	/** Why the files of a message could not be put back in the field. */
	notBack(field: Field): string | undefined {
		return this.stuck.get(field);
	}

	isBusy(field: Field): boolean {
		return this.moving.has(field);
	}

	notSent(field: Field): boolean {
		return this.unkept.has(field);
	}

	unsaved(field: Field): boolean {
		return this.failed.has(field);
	}

	/** While a field is being sent from, what is written in it is handed to the core once that is over. */
	write(field: Field, text: string): Promise<void> {
		this.unkept.delete(field);
		this.hold(field, text);
		// Until then the core holds the words on their way, which would be lost if this took their place.
		if (this.sending.has(field)) return Promise.resolve();
		return setDraft(field, text).then(
			() => this.mark(field, false),
			(problem) => {
				// A conversation that has just gone keeps no draft, and there is nothing to say about it.
				this.mark(field, problem !== "unknown");
				throw problem;
			},
		);
	}

	/**
	 * Sends what is in a field, unless its words are already on their way. They leave the field at the press, so that
	 * what is typed next starts from nothing, and come back, under it, only if they could not be kept. Its files go with
	 * them: the core takes the ones of the field the words were written in. `action` resolves once all is safe there.
	 */
	send(field: Field, action: (text: string, files: readonly Attached[]) => Promise<void>): Promise<void> {
		// What could not be put back is past once something else leaves.
		this.stuck.delete(field);
		if (this.moving.has(field)) return Promise.resolve();
		const text = this.read(field);
		const files = this.files(field);
		// Not before each is in the core, or it would stay behind.
		if (files.some((one) => !one.ref)) return Promise.resolve();
		this.sending.add(field);
		this.unkept.delete(field);
		this.hold(field, "");
		this.show(field, NONE);
		return this.turn(field, async () => {
			let kept = false;
			try {
				await action(text, files);
				kept = true;
				for (const one of files) if (one.url) URL.revokeObjectURL(one.url);
			} finally {
				if (!kept) {
					const since = this.read(field);
					this.hold(field, since && text ? `${since}\n${text}` : since || text);
					this.show(field, [...files, ...this.files(field)]);
				}
				this.sending.delete(field);
				// What cannot be saved of it is said under the field.
				await this.write(field, this.read(field)).catch(() => {});
				if (!kept) this.unkept.add(field);
			}
		});
	}

	/**
	 * The one way the person's words leave where they were kept: first they are in a field, under what is there, and
	 * saved; only then is the other place let go, by `letGo` or by dismissing it. One that cannot be saved, or let go,
	 * stays where it was.
	 */
	async reclaim(
		field: Field,
		text: string,
		from?: Asked,
		letGo?: () => Promise<void>,
		/** What came with the words: put in the field with them, as new files. */
		came?: { conversation: ConversationId; files: FileRef[] },
	): Promise<void> {
		// A send from the field holds the words it took until it is over: nothing can be saved there before.
		// Not through `settled`: between its end and what follows another one could begin.
		while (this.moving.has(field)) await this.moving.get(field)?.catch(() => {});
		const key = from && JSON.stringify(from);
		if (key && this.taken.has(key)) return;
		if (key) this.taken.add(key);
		await this.turn(field, async () => {
			this.stuck.delete(field);
			const there = this.read(field);
			const both = there && text ? `${there}\n${text}` : there || text;
			let again: FileRef[] = [];
			try {
				if (came?.files.length) {
					again = await refillFiles(field, came.conversation, came.files);
					this.show(field, [...this.files(field), ...again.map((ref) => known(ref))]);
				}
				if (text) await this.write(field, both);
				if (!from) return;
				await (letGo ? letGo() : dismiss(from));
			} catch (problem) {
				if (key) this.taken.delete(key);
				// Said under the field: the press did something, and this is what.
				if (came?.files.length && !again.length) this.stuck.set(field, String(problem));
				for (const ref of again) this.detach(field, ref.id);
				// It is still where it was, so it is taken out of the field again, with what was typed after it left there.
				const now = this.read(field);
				if (text && now.startsWith(both)) await this.write(field, there + now.slice(both.length)).catch(() => {});
				throw problem;
			}
			// The core let go of what was begun in a conversation that was never there, together with its refusal.
			if (from.kind === "conversation") this.hold(from.conversation, "");
		});
	}

	/** What was refused after it was taken can be taken again. */
	release(from: Asked): void {
		this.taken.delete(JSON.stringify(from));
	}

	/** Waits until nothing is on its way out of or into a field. */
	async settled(field: Field): Promise<void> {
		while (this.moving.has(field)) await this.moving.get(field)?.catch(() => {});
	}

	/** One thing at a time for a field. */
	private turn(field: Field, what: () => Promise<void>): Promise<void> {
		const done = what().finally(() => {
			this.moving.delete(field);
			this.tell();
		});
		// `what` has run up to its first wait: it is not over before this.
		this.moving.set(field, done);
		this.tell();
		return done;
	}

	private hold(field: Field, text: string) {
		const had = this.holds(field);
		if (text) this.texts.set(field, text);
		else this.texts.delete(field);
		if (had !== this.holds(field)) this.changed(this.filled());
		this.tell();
	}

	private mark(field: Field, failed: boolean) {
		if (failed === this.failed.has(field)) return;
		if (failed) this.failed.add(field);
		else this.failed.delete(field);
		this.tell();
	}

	private tell() {
		for (const listener of this.listeners) listener();
	}
}
