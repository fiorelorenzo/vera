import { type ComponentProps, type ReactNode, type Ref, useId, useRef } from "react";
import { IconButton } from "./Button";
import look from "./Field.module.css";
import { Icon } from "./Icon";
import { useWords, words } from "./language";
import { isOutside } from "./pointer";

const all = words({
	it: { send: "Invia", talk: "Parla", stop: "Ferma" },
	en: { send: "Send", talk: "Talk", stop: "Stop" },
});

type Entry = HTMLInputElement | HTMLTextAreaElement;

/**
 * One value the person writes. Its name is heard, and shows as long as the field is empty. Everything an input takes
 * goes to it, so that a screen can ask for digits, a date or an answer that is required.
 */
export function Field({
	label,
	value,
	onChange,
	lines,
	error,
	end,
	ref,
	type = "text",
	...input
}: Omit<ComponentProps<"input">, "value" | "onChange" | "ref" | "children"> & {
	label: string;
	value: string;
	onChange(value: string): void;
	/** More than one line makes it a text of that height. */
	lines?: number;
	/** Why what is written cannot be used. */
	error?: string | undefined;
	/** A button that belongs to the field. */
	end?: ReactNode;
	ref?: Ref<Entry> | undefined;
}) {
	const own = useId();
	const id = input.id ?? own;
	const wrong = `${id}wrong`;
	const shared = {
		autoComplete: "off",
		placeholder: label,
		...input,
		id,
		value,
		"aria-invalid": !!error,
		"aria-describedby": error ? wrong : input["aria-describedby"],
	};
	return (
		<div className={look.field}>
			<label htmlFor={id} className="unseen">
				{label}
			</label>
			<div className={look.box}>
				{lines ? (
					// What is passed is what the two elements have in common.
					<textarea
						{...(shared as ComponentProps<"textarea">)}
						ref={ref as Ref<HTMLTextAreaElement>}
						rows={lines}
						onChange={(event) => onChange(event.target.value)}
					/>
				) : (
					<input
						{...shared}
						ref={ref as Ref<HTMLInputElement>}
						type={type}
						onChange={(event) => onChange(event.target.value)}
					/>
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

/** Held at least this long, the microphone sends on release; let go sooner, it goes on listening. */
const TALK_HOLD_MS = 500;

export type Talk = {
	listening: boolean;
	start(): void;
	/** `send` when it was held: otherwise what was heard stays in the field, to be read. */
	stop(send: boolean): void;
};

/**
 * Where a message is written. It grows with the text. Enter sends and Shift+Enter starts a line. With nothing written,
 * the microphone takes the place of Send, where the screen can listen: a tap starts it and another ends it, and held it
 * sends on release. What a textarea takes goes to it, so that a screen can put its own keys first.
 */
export function MessageField({
	label,
	placeholder = label,
	value,
	onChange,
	onSend,
	talk,
	before,
	busy = false,
	disabled = false,
	onKeyDown,
	...textarea
}: Omit<ComponentProps<"textarea">, "value" | "onChange" | "children"> & {
	label: string;
	value: string;
	onChange(value: string): void;
	onSend(): void;
	talk?: Talk | undefined;
	/** What goes left of the text, like the button that attaches. */
	before?: ReactNode;
	/** The message is leaving: it cannot be sent again. */
	busy?: boolean;
}) {
	const say = useWords(all);
	const written = value.trim() !== "";
	/** The press of the pointer on the microphone that has not been answered by its click yet. */
	const press = useRef<{ at: number } | "done">(undefined);
	const send = () => {
		if (written && !busy && !disabled) onSend();
	};
	return (
		<div className={look.message}>
			{before}
			{/* The hidden copy of the text behind the field gives it its height. */}
			<div className={look.grow} data-value={value || placeholder}>
				<textarea
					rows={1}
					{...textarea}
					aria-label={label}
					placeholder={placeholder}
					value={value}
					disabled={disabled}
					onChange={(event) => onChange(event.target.value)}
					onKeyDown={(event) => {
						// A screen that used the key, like a menu of names, says so by preventing what it would do.
						onKeyDown?.(event);
						if (event.defaultPrevented || event.key !== "Enter" || event.shiftKey) return;
						// Enter that ends the composing of a character is not the person's: Safari says so only with 229.
						if (event.nativeEvent.isComposing || event.keyCode === 229) return;
						event.preventDefault();
						send();
					}}
				/>
			</div>
			{/* Two elements, so that a second tap where Send was does not reach the microphone. */}
			{talk && (talk.listening || !written) ? (
				<IconButton
					key="talk"
					icon="mic"
					label={talk.listening ? say.stop : say.talk}
					className={look.talk ?? ""}
					data-listening={talk.listening || undefined}
					disabled={disabled}
					onPointerDown={(event) => {
						press.current = undefined;
						if (event.button !== 0 || talk.listening) return;
						event.currentTarget.setPointerCapture?.(event.pointerId);
						press.current = { at: Date.now() };
						talk.start();
					}}
					onPointerMove={(event) => {
						if (typeof press.current !== "object" || !isOutside(event)) return;
						// Slid away: what was said is kept, and not sent.
						press.current = "done";
						talk.stop(false);
					}}
					onPointerUp={() => {
						if (typeof press.current !== "object" || Date.now() - press.current.at < TALK_HOLD_MS) return;
						press.current = "done";
						talk.stop(true);
					}}
					onPointerCancel={() => {
						if (typeof press.current !== "object") return;
						press.current = undefined;
						talk.stop(false);
					}}
					onContextMenu={(event) => event.preventDefault()}
					onClick={(event) => {
						// The click that follows the press which started or ended it has nothing left to do.
						const answered = press.current !== undefined && event.detail !== 0;
						press.current = undefined;
						if (answered) return;
						if (talk.listening) talk.stop(false);
						else talk.start();
					}}
				/>
			) : (
				<IconButton
					key="send"
					icon="send"
					label={say.send}
					className={look.send ?? ""}
					busy={busy}
					disabled={!written || disabled}
					onClick={send}
				/>
			)}
		</div>
	);
}
