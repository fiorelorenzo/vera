import { type Asked, type ConversationId, type Draft, dismiss, setDraft } from "@vera/client";

/** The field that starts a new conversation is `null`. */
export type Field = ConversationId | null;

/**
 * What is in every field, the only place the page keeps it: a field draws from here, so that it is filled at once and
 * two views of it never disagree. Each change is handed to the core, so that closing the app loses nothing.
 */
export class Drafts {
	private readonly texts: Map<Field, string>;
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
		this.texts = new Map(kept.map((draft) => [draft.conversation, draft.text]));
		changed(new Set(this.texts.keys()));
	}

	/** Hears every change of what follows. */
	readonly subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	};

	read(field: Field): string {
		return this.texts.get(field) ?? "";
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
	 * what is typed next starts from nothing, and come back, under it, only if they could not be kept. `action` resolves
	 * once they are safe in the core.
	 */
	send(field: Field, action: (text: string) => Promise<void>): Promise<void> {
		if (this.moving.has(field)) return Promise.resolve();
		const text = this.read(field);
		this.sending.add(field);
		this.unkept.delete(field);
		this.hold(field, "");
		return this.move(field, async () => {
			let kept = false;
			try {
				await action(text);
				kept = true;
			} finally {
				if (!kept) {
					const since = this.read(field);
					this.hold(field, since ? `${since}\n${text}` : text);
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
	async reclaim(field: Field, text: string, from?: Asked, letGo?: () => Promise<void>): Promise<void> {
		// A send from the field holds the words it took until it is over: nothing can be saved there before.
		// Not through `settled`: between its end and what follows another one could begin.
		while (this.moving.has(field)) await this.moving.get(field)?.catch(() => {});
		const key = from && JSON.stringify(from);
		if (key && this.taken.has(key)) return;
		if (key) this.taken.add(key);
		await this.move(field, async () => {
			const there = this.read(field);
			const both = there && text ? `${there}\n${text}` : there || text;
			try {
				if (text) await this.write(field, both);
				if (!from) return;
				await (letGo ? letGo() : dismiss(from));
			} catch (problem) {
				if (key) this.taken.delete(key);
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

	private move(field: Field, what: () => Promise<void>): Promise<void> {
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
		const had = this.texts.has(field);
		if (text) this.texts.set(field, text);
		else this.texts.delete(field);
		if (had !== !!text) this.changed(new Set(this.texts.keys()));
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
