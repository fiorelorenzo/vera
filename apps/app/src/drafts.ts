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

	isSending(field: Field): boolean {
		return this.sending.has(field);
	}

	unsaved(field: Field): boolean {
		return this.failed.has(field);
	}

	/** While a field is being sent from, what is written in it is handed to the core once that is over. */
	write(field: Field, text: string): Promise<void> {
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
	 * Sends what is in a field, unless a send from it is already on its way. The words leave the field at the press, so
	 * that what is typed next starts from nothing, and come back, under it, only if they could not be kept. `action`
	 * resolves once they are safe in the core.
	 */
	async send(field: Field, action: (text: string) => Promise<void>): Promise<void> {
		if (this.sending.has(field)) return;
		const text = this.read(field);
		this.sending.add(field);
		this.hold(field, "");
		try {
			await action(text);
		} catch (problem) {
			const since = this.read(field);
			this.hold(field, since ? `${since}\n${text}` : text);
			throw problem;
		} finally {
			this.sending.delete(field);
			this.tell();
			// What cannot be saved of it is said under the field.
			await this.write(field, this.read(field)).catch(() => {});
		}
	}

	/**
	 * The one way the person's words leave where they were kept: first they are in a field, under what is there, and
	 * saved; only then are the other places let go.
	 */
	async reclaim(field: Field, text: string, from: readonly Asked[]): Promise<void> {
		const there = this.read(field);
		const both = there ? `${there}\n${text}` : text;
		try {
			await this.write(field, both);
		} catch (problem) {
			// It is still where it was, so it is not left twice.
			if (this.read(field) === both) this.hold(field, there);
			throw problem;
		}
		for (const asked of from) {
			await dismiss(asked);
			// The core let go of what was begun in a conversation that was never there, together with its refusal.
			if (asked.kind === "conversation") this.hold(asked.conversation, "");
		}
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
