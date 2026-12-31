import { type ReactNode, useId, useRef } from "react";
import { Icon } from "./Icon";
import { useWords, words } from "./language";
import look from "./Tabs.module.css";

const all = words({ it: { problem: "problema" }, en: { problem: "problem" } });

export type Tab<T extends string> = {
	value: T;
	label: string;
	/** How many things wait in it. `alert` when something went wrong in them. */
	count?: number;
	alert?: boolean;
};

/** Sides of the same thing, one shown at a time. Arrows, Home and End move between them. */
export function Tabs<const T extends string>({
	label,
	tabs,
	value,
	onChange,
	children,
}: {
	label: string;
	/** The tabs say which values there are. */
	tabs: readonly Tab<T>[];
	value: NoInfer<T>;
	onChange(value: NoInfer<T>): void;
	/** What the chosen tab shows. */
	children: ReactNode;
}) {
	const say = useWords(all);
	const id = useId();
	const list = useRef<HTMLDivElement>(null);
	const move = (to: number) => {
		const next = tabs.at(to % tabs.length);
		if (!next) return;
		onChange(next.value);
		list.current?.querySelector<HTMLElement>(`[id="${id}${next.value}"]`)?.focus();
	};
	return (
		<div className={look.tabs}>
			<div ref={list} role="tablist" aria-label={label} className={look.list}>
				{tabs.map((tab, at) => (
					<button
						key={tab.value}
						id={`${id}${tab.value}`}
						type="button"
						role="tab"
						aria-selected={tab.value === value}
						aria-controls={`${id}panel`}
						tabIndex={tab.value === value ? 0 : -1}
						onClick={() => onChange(tab.value)}
						onKeyDown={(event) => {
							const to = {
								ArrowRight: at + 1,
								ArrowLeft: at - 1,
								Home: 0,
								End: tabs.length - 1,
							}[event.key];
							if (to === undefined) return;
							event.preventDefault();
							move(to);
						}}
					>
						{tab.label}
						{tab.count !== undefined && (
							<em data-alert={tab.alert || undefined}>
								{tab.alert && (
									<>
										<Icon name="warning" />
										<span className="unseen">{say.problem}</span>
									</>
								)}
								{tab.count}
							</em>
						)}
					</button>
				))}
			</div>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a panel with nothing to focus is still reached by key */}
			<div id={`${id}panel`} role="tabpanel" aria-labelledby={`${id}${value}`} tabIndex={0} className={look.panel}>
				{children}
			</div>
		</div>
	);
}
