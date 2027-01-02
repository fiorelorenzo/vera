import { type ReactNode, useId } from "react";
import look from "./Choice.module.css";

/* Every one of these is a native radio, checkbox or range underneath: the keys and what a screen reader says come with
   it, and are the ones the person already knows. */

export type Option<T extends string> = {
	value: T;
	label: string;
	detail?: string;
	lang?: string;
	icon?: ReactNode;
	/** What the screen finds it by, on a card. */
	setting?: string;
};

type Pick<T extends string> = {
	/** The question, or the name of what is chosen. */
	label: string;
	/** The options say which values there are. */
	options: readonly Option<T>[];
	value: NoInfer<T> | undefined;
	onChange(value: NoInfer<T>): void;
};

/** One of a few short words, side by side. */
export function Segmented<const T extends string>({ label, options, value, onChange }: Pick<T>) {
	const name = useId();
	return (
		<fieldset className={look.segments}>
			<legend className="unseen">{label}</legend>
			{options.map((option) => (
				<label key={option.value} className={look.segment} lang={option.lang}>
					<input type="radio" name={name} checked={option.value === value} onChange={() => onChange(option.value)} />
					<span>
						{option.icon}
						{option.label}
					</span>
				</label>
			))}
		</fieldset>
	);
}

/** One of a few answers, each with a line that says more, like the one the agent advises. */
export function ChoiceCards<const T extends string>({ label, options, value, onChange }: Pick<T>) {
	const name = useId();
	return (
		<fieldset className={look.cards}>
			<legend>{label}</legend>
			<div>
				{options.map((option) => (
					<label key={option.value} className={look.card} lang={option.lang} data-setting={option.setting}>
						<input type="radio" name={name} checked={option.value === value} onChange={() => onChange(option.value)} />
						<span>
							{option.icon}
							{option.label}
							{option.detail && <small>{option.detail}</small>}
						</span>
					</label>
				))}
			</div>
		</fieldset>
	);
}

type Toggle = {
	label: string;
	detail?: string;
	checked: boolean;
	onChange(checked: boolean): void;
	disabled?: boolean;
};

/** A setting that is on or off, and takes effect at once. */
export function Switch({ label, detail, checked, onChange, disabled }: Toggle) {
	const id = useId();
	return (
		<label className={look.switch}>
			<span>
				<span id={id}>{label}</span>
				{detail && <small id={`${id}more`}>{detail}</small>}
			</span>
			<input
				type="checkbox"
				role="switch"
				aria-checked={checked}
				aria-labelledby={id}
				aria-describedby={detail ? `${id}more` : undefined}
				checked={checked}
				disabled={disabled}
				onChange={(event) => onChange(event.target.checked)}
			/>
		</label>
	);
}

/** One thing of a list that is taken or left, before a button does the rest. */
export function Check({ label, detail, checked, onChange, disabled }: Toggle) {
	const id = useId();
	return (
		<label className={look.check}>
			<input
				type="checkbox"
				aria-labelledby={id}
				aria-describedby={detail ? `${id}more` : undefined}
				checked={checked}
				disabled={disabled}
				onChange={(event) => onChange(event.target.checked)}
			/>
			<span>
				<span id={id}>{label}</span>
				{detail && <small id={`${id}more`}>{detail}</small>}
			</span>
		</label>
	);
}

/** An amount between two ends. */
export function Slider({
	label,
	value,
	onChange,
	min = 0,
	max = 100,
	step = 1,
	ends,
	say,
}: {
	label: string;
	value: number;
	onChange(value: number): void;
	min?: number;
	max?: number;
	step?: number;
	/** The words at the two ends, like "Short" and "Long". */
	ends?: readonly [string, string];
	/** The value in words, when the number alone says nothing. */
	say?: (value: number) => string;
}) {
	return (
		<div className={look.slider}>
			{ends && <span aria-hidden="true">{ends[0]}</span>}
			<input
				type="range"
				aria-label={label}
				aria-valuetext={say?.(value)}
				min={min}
				max={max}
				step={step}
				value={value}
				onChange={(event) => onChange(event.target.valueAsNumber)}
			/>
			{ends && <span aria-hidden="true">{ends[1]}</span>}
		</div>
	);
}
