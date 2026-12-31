import type { Limits } from "@vera/client";
import { MessageField, plural, useWords, words } from "@vera/ui";
import { useEffect, useRef, useState } from "react";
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
	onSend,
}: {
	drafts: Drafts;
	field: Field;
	limits: Limits;
	placeholder: string;
	disabled?: boolean;
	/** Takes the focus when it appears: where there is a keyboard, not where it would cover the screen. */
	focus?: boolean;
	onSend(text: string): Promise<void>;
}) {
	const say = useWords(all);
	const [text, setText] = useState(() => drafts.read(field));
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<"notSent" | "notKept">();
	const latest = useRef(text);
	const area = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		if (focus) area.current?.focus({ preventScroll: true });
	}, [focus]);

	const write = (next: string) => {
		latest.current = next;
		setText(next);
		setFailed(undefined);
		drafts.write(field, next).catch((problem) => {
			// A conversation that has just gone keeps no draft, and there is nothing to say about it.
			if (problem !== "unknown") setFailed("notKept");
		});
	};
	// Counted only when it can matter: a character is three bytes at the most.
	const size = text.length * 3 > limits.message * 0.9 ? bytes.encode(text).length : 0;
	const over = size - limits.message;
	return (
		<MessageField
			ref={area}
			label={say.message}
			placeholder={placeholder}
			value={text}
			onChange={write}
			disabled={disabled}
			busy={busy}
			refused={over > 0}
			note={over > 0 ? say.over(over) : failed ? say[failed] : size > limits.message * 0.9 ? say.near : undefined}
			onSend={() => {
				setBusy(true);
				onSend(text)
					.then(
						// What was written meanwhile stays, without what has just left.
						() => {
							if (latest.current.startsWith(text)) write(latest.current.slice(text.length));
						},
						() => setFailed("notSent"),
					)
					.finally(() => setBusy(false));
			}}
		/>
	);
}
