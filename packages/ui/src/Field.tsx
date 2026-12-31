import { type ReactNode, useId } from "react";
import { IconButton } from "./Button";
import look from "./Field.module.css";
import { Icon } from "./Icon";
import { useWords, words } from "./language";

const all = words({
	it: { send: "Invia", talk: "Parla" },
	en: { send: "Send", talk: "Talk" },
});

/** One value the person writes. Its name is heard, and shows as long as the field is empty. */
export function Field({
	label,
	value,
	onChange,
	lines,
	type = "text",
	autoComplete = "off",
	maxLength,
	disabled,
	error,
	end,
}: {
	label: string;
	value: string;
	onChange(value: string): void;
	/** More than one line makes it a text of that height. */
	lines?: number;
	type?: "text" | "email" | "password" | "search" | "tel" | "url";
	autoComplete?: string;
	maxLength?: number;
	disabled?: boolean;
	/** Why what is written cannot be used. */
	error?: string | undefined;
	/** A button that belongs to the field. */
	end?: ReactNode;
}) {
	const id = useId();
	const wrong = `${id}wrong`;
	const shared = {
		id,
		value,
		maxLength,
		disabled,
		autoComplete,
		placeholder: label,
		"aria-invalid": !!error,
		"aria-describedby": error ? wrong : undefined,
	};
	return (
		<div className={look.field}>
			<label htmlFor={id} className="unseen">
				{label}
			</label>
			<div className={look.box}>
				{lines ? (
					<textarea {...shared} rows={lines} onChange={(event) => onChange(event.target.value)} />
				) : (
					<input {...shared} type={type} onChange={(event) => onChange(event.target.value)} />
				)}
				{end}
			</div>
			{error && (
				<p id={wrong} className={look.error}>
					<Icon name="warning" />
					{error}
				</p>
			)}
		</div>
	);
}

/**
 * Where a message is written. It grows with the text. Enter sends and Shift+Enter starts a line. With nothing written,
 * the microphone takes the place of Send, where the screen can listen.
 */
export function MessageField({
	label,
	placeholder = label,
	value,
	onChange,
	onSend,
	onTalk,
	before,
}: {
	label: string;
	placeholder?: string;
	value: string;
	onChange(value: string): void;
	onSend(): void;
	onTalk?: (() => void) | undefined;
	/** What goes left of the text, like the button that attaches. */
	before?: ReactNode;
}) {
	const say = useWords(all);
	const written = value.trim() !== "";
	return (
		<div className={look.message}>
			{before}
			{/* The hidden copy of the text behind the field gives it its height. */}
			<div className={look.grow} data-value={value || placeholder}>
				<textarea
					aria-label={label}
					placeholder={placeholder}
					rows={1}
					value={value}
					onChange={(event) => onChange(event.target.value)}
					onKeyDown={(event) => {
						// Enter that ends the composing of a character is not the person's Enter.
						if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
						event.preventDefault();
						if (written) onSend();
					}}
				/>
			</div>
			{written || !onTalk ? (
				<IconButton icon="send" label={say.send} className={look.send ?? ""} disabled={!written} onClick={onSend} />
			) : (
				<IconButton icon="mic" label={say.talk} className={look.talk ?? ""} onClick={onTalk} />
			)}
		</div>
	);
}
