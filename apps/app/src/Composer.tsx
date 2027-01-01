import type { Limits } from "@vera/client";
import { MessageField, plural, useWords, words } from "@vera/ui";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { Drafts, Field } from "./drafts";

const all = words({
	it: {
		message: "Messaggio",
		near: "Vicino alla lunghezza massima di un messaggio.",
		over: plural({
			one: "Troppo lungo: togli almeno {n} carattere per inviarlo.",
			other: "Troppo lungo: togli circa {n} caratteri per inviarlo.",
		}),
		notSent: "Il messaggio non è stato salvato sul dispositivo. Riprova.",
		notKept: "La bozza non viene salvata sul dispositivo.",
	},
	en: {
		message: "Message",
		near: "Close to the longest a message can be.",
		over: plural({
			one: "Too long: remove at least {n} character to send it.",
			other: "Too long: remove about {n} characters to send it.",
		}),
		notSent: "The message was not saved on the device. Try again.",
		notKept: "The draft is not being saved on the device.",
	},
});

const bytes = new TextEncoder();

/**
 * Where a message is written, filled with what was left there. It says before sending that the text is too long: a
 * character takes at least a byte, so removing as many characters as there are bytes over is always enough.
 */
export function Composer({
	drafts,
	field,
	limits,
	placeholder,
	disabled = false,
	focus = false,
	stop,
	before,
	onSend,
}: {
	drafts: Drafts;
	field: Field;
	limits: Limits;
	placeholder: string;
	disabled?: boolean;
	/** Takes the focus when it appears: where there is a keyboard, not where it would cover the screen. */
	focus?: boolean;
	stop?: Parameters<typeof MessageField>[0]["stop"];
	/** What goes left of the text. */
	before?: Parameters<typeof MessageField>[0]["before"];
	/** Resolves once the text is safe in the core. */
	onSend(text: string): Promise<void>;
}) {
	const say = useWords(all);
	const text = useSyncExternalStore(drafts.subscribe, () => drafts.read(field));
	const busy = useSyncExternalStore(drafts.subscribe, () => drafts.isBusy(field));
	const unsaved = useSyncExternalStore(drafts.subscribe, () => drafts.unsaved(field));
	const notSent = useSyncExternalStore(drafts.subscribe, () => drafts.notSent(field));
	const area = useRef<HTMLTextAreaElement>(null);
	// In the same step that draws the field: a focus that comes later is lost to a person who is already typing.
	useLayoutEffect(() => {
		const node = area.current;
		if (!focus || !node) return;
		node.focus({ preventScroll: true });
		// After what was left there, where the person stopped.
		node.setSelectionRange(node.value.length, node.value.length);
	}, [focus]);

	// Counted only when it can matter: a character is three bytes at the most.
	const size = text.length * 3 > limits.message * 0.9 ? bytes.encode(text).length : 0;
	const over = size - limits.message;
	return (
		<MessageField
			ref={area}
			label={say.message}
			placeholder={placeholder}
			value={text}
			onChange={(next) => {
				// What cannot be saved is said under the field.
				drafts.write(field, next).catch(() => {});
			}}
			disabled={disabled}
			busy={busy}
			refused={over > 0}
			stop={stop}
			before={before}
			note={
				over > 0
					? say.over(over)
					: notSent
						? say.notSent
						: unsaved
							? say.notKept
							: size > limits.message * 0.9
								? say.near
								: undefined
			}
			onSend={() => {
				// Said under the field, also to who comes back to it.
				drafts.send(field, onSend).catch(() => {});
			}}
		/>
	);
}
