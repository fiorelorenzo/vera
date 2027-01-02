import type { Limits } from "@vera/client";
import { MessageField, plural, useWords, words } from "@vera/ui";
import { type RefObject, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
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
/** After this long with no key and no pointer, an empty field lets go of the caret. */
const REST_MS = 30_000;

/*
 * The caret of a field that has the focus costs as much as all the rest of a screen at work, and it blinks whether or not
 * anybody is there. So after a while of nothing an empty field lets go of it, and the first key or movement of the pointer
 * gives it back before the key is typed: who is there finds it where it was. Only where the field took the focus by
 * itself: on a phone letting go would close the keyboard.
 */
function useRestingCaret(area: RefObject<HTMLTextAreaElement | null>, may: boolean) {
	useEffect(() => {
		if (!may) return;
		let rested = false;
		let timer: number;
		const rest = () => {
			const node = area.current;
			// A caret somebody brought there with the keyboard stays: they are finding their way with it.
			if (!node || node !== document.activeElement || node.value || node.closest("[data-ring]")) return;
			rested = true;
			node.blur();
		};
		const here = () => {
			window.clearTimeout(timer);
			timer = window.setTimeout(rest, REST_MS);
			// Only if nothing else has taken the focus in the meantime.
			if (rested && document.activeElement === document.body) area.current?.focus({ preventScroll: true });
			rested = false;
		};
		const signs = ["keydown", "pointermove", "pointerdown"] as const;
		for (const sign of signs) addEventListener(sign, here, true);
		here();
		return () => {
			for (const sign of signs) removeEventListener(sign, here, true);
			window.clearTimeout(timer);
		};
	}, [area, may]);
}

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
	useRestingCaret(area, focus);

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
