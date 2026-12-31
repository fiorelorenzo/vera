import { type ConversationId, type Draft, setDraft } from "@vera/client";

/** The field that starts a new conversation is `null`. */
export type Field = ConversationId | null;

/**
 * What is in every field, held here so that a field is filled at once, and handed to the core at each change, so that
 * closing the app at any moment loses nothing.
 */
export class Drafts {
	private readonly texts: Map<Field, string>;

	/** `changed` hears which fields have something in them, when that changes. */
	constructor(
		kept: readonly Draft[],
		private readonly changed: (fields: ReadonlySet<Field>) => void,
	) {
		this.texts = new Map(kept.map((draft) => [draft.conversation, draft.text]));
		changed(new Set(this.texts.keys()));
	}

	read(field: Field): string {
		return this.texts.get(field) ?? "";
	}

	write(field: Field, text: string): Promise<void> {
		const had = this.texts.has(field);
		if (text) this.texts.set(field, text);
		else this.texts.delete(field);
		if (had !== !!text) this.changed(new Set(this.texts.keys()));
		return setDraft(field, text);
	}

	/** Puts back a text that was taken out of the field, under what may have been written since. */
	restore(field: Field, text: string): Promise<void> {
		const there = this.read(field);
		return this.write(field, there ? `${there}\n${text}` : text);
	}
}
