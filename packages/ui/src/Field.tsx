import { type ComponentProps, type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { announce } from "./announce";
import { IconButton } from "./Button";
import look from "./Field.module.css";
import { Icon } from "./Icon";
import { useWords, words } from "./language";
import { fromTab, isOutside } from "./pointer";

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
	files,
	busy = false,
	disabled = false,
	note,
	refused = false,
	stop,
	onKeyDown,
	onFocus,
	onBlur,
	...textarea
}: Omit<ComponentProps<"textarea">, "value" | "onChange" | "children"> & {
	label: string;
	value: string;
	onChange(value: string): void;
	onSend(): void;
	talk?: Talk | undefined;
	/** What goes left of the text, like the button that attaches. */
	before?: ReactNode;
	/** What leaves with the words, above them: with it there is something to send also with no words. */
	files?: ReactNode;
	/** The message is leaving: it cannot be sent again. */
	busy?: boolean;
	/** What the person should know about what is written, before they send it. */
	note?: string | undefined;
	/** It cannot be sent as it is: the note says why. */
	refused?: boolean;
	/** Something is going on that can be stopped: the button stays beside Send, whatever is written. */
	/** `busy` while it has been asked and not done. */
	stop?: { label: string; shortcut: string; onStop(): void; busy?: boolean } | undefined;
}) {
	const say = useWords(all);
	const written = value.trim() !== "" || !!files;
	const about = useId();
	/* A field one writes in shows its caret. The ring is for who came to it from another control with the keyboard. */
	const [ring, setRing] = useState(false);
	// A note that appears already written is often not read by itself, so it is said: once, not at each key.
	// What refuses counts as the person types, and is one thing to be told.
	const told = refused ? true : note;
	// biome-ignore lint/correctness/useExhaustiveDependencies: said when it appears or changes what it asks
	useEffect(() => {
		if (note) announce(note);
	}, [told]);
	/** The press of the pointer on the microphone that has not been answered by its click yet. */
	const press = useRef<{ at: number } | "done">(undefined);
	const send = () => {
		if (written && !busy && !disabled && !refused) onSend();
	};
	// The wrapper is there with and without a note, so that the field is never made again while it is written in.
	return (
		<div className={look.composer}>
			{note && (
				<p id={about} className={refused ? look.error : look.note}>
					{refused && <Icon name="warning" />}
					{note}
				</p>
			)}
			<div className={look.message} data-ring={ring || undefined} data-files={files ? "" : undefined}>
				{files && <div className={look.files}>{files}</div>}
				{before}
				{/* The hidden copy of the text behind the field gives it its height. */}
				<div className={look.grow} data-value={value || placeholder}>
					<textarea
						rows={1}
						{...textarea}
						aria-label={label}
						aria-describedby={note ? about : undefined}
						aria-invalid={refused || undefined}
						placeholder={placeholder}
						value={value}
						disabled={disabled}
						onFocus={(event) => {
							setRing(fromTab());
							onFocus?.(event);
						}}
						onBlur={(event) => {
							setRing(false);
							onBlur?.(event);
						}}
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
				{stop && (
					<IconButton
						icon="stop"
						label={stop.label}
						aria-keyshortcuts={stop.shortcut}
						className={look.stop ?? ""}
						busy={stop.busy}
						onClick={stop.onStop}
					/>
				)}
				{/* Two elements, so that a second tap where Send was does not reach the microphone. */}
				{talk && (talk.listening || !written) ? (
					<IconButton
						key="talk"
						// Held, it listens.
						tip={false}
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
						disabled={!busy && (!written || disabled || refused)}
						onClick={send}
					/>
				)}
			</div>
		</div>
	);
}
