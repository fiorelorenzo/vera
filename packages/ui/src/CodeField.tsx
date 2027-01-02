import { useId } from "react";
import look from "./CodeField.module.css";
import { Icon } from "./Icon";
import { useWords, words } from "./language";
import { Waiting } from "./Waiting";

const all = words({
	it: { checking: "Controllo i numeri" },
	en: { checking: "Checking the numbers" },
});

/** How many numbers a code has. */
const LENGTH = 6;

/**
 * The six numbers of a mail, drawn as six places over one field: a paste and the system's autofill fill them at once.
 * Whatever is written that is not a number is left out. `busy` while they are checked, and they say so by moving.
 * Numbers that were refused stay, to be compared with the mail; what is written or pasted after all six replaces them.
 */
export function CodeField({
	label,
	value,
	onChange,
	error,
	busy = false,
	autoFocus = false,
}: {
	label: string;
	value: string;
	onChange(value: string): void;
	/** Why what is written cannot be used. */
	error?: string | undefined;
	busy?: boolean;
	autoFocus?: boolean;
}) {
	const say = useWords(all);
	const id = useId();
	const wrong = `${id}wrong`;
	return (
		<div className={look.code}>
			<label htmlFor={id} className="unseen">
				{label}
			</label>
			<div className={look.places} aria-busy={busy || undefined} data-wrong={error ? "" : undefined}>
				<input
					id={id}
					// Over the places on purpose: what it shows of its own is unseen.
					data-covers=""
					value={value}
					inputMode="numeric"
					autoComplete="one-time-code"
					spellCheck={false}
					// biome-ignore lint/a11y/noAutofocus: asked for where it is the one field of the screen
					autoFocus={autoFocus}
					readOnly={busy}
					aria-invalid={!!error}
					aria-describedby={error ? wrong : undefined}
					onChange={(event) => {
						let typed = event.target.value.replace(/\D/g, "");
						if (error && value.length === LENGTH && typed.length > LENGTH && typed.startsWith(value)) {
							typed = typed.slice(LENGTH);
						}
						onChange(typed.slice(0, LENGTH));
					}}
				/>
				{Array.from({ length: LENGTH }, (_, at) => (
					// The places are where they stand: never moved, never taken out.
					// biome-ignore lint/suspicious/noArrayIndexKey: as above
					<span key={at} aria-hidden="true" data-next={at === value.length ? "" : undefined}>
						{value[at]}
					</span>
				))}
			</div>
			{busy && <Waiting className={look.checking ?? ""}>{say.checking}</Waiting>}
			{error && (
				<p id={wrong} className={look.error}>
					<Icon name="warning" />
					{error}
				</p>
			)}
		</div>
	);
}
