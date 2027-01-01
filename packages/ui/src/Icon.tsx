import look from "./Icon.module.css";

const PATHS = {
	check: "M3 10.5l4.5 4.5L17 5",
	send: "M10 17V3M4 9l6-6 6 6",
	back: "M12.5 3.5L6 10l6.5 6.5",
	close: "M5 5l10 10M15 5L5 15",
	plus: "M10 3v14M3 10h14",
	mic: "M10 2.5a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0V5A2.5 2.5 0 0 1 10 2.5zM5 9.5a5 5 0 0 0 10 0M10 14.5v3",
	warning: "M10 3l8 14H2zM10 8.5v3.5M10 14.5v.1",
	offline: "M3 3l14 14M2.5 8a11 11 0 0 1 4-2.6M17.5 8A11 11 0 0 0 9 5.1M5.5 11.5a7 7 0 0 1 3-1.7M10 15.5v.1",
	expand: "M11.5 3H17v5.5M17 3l-5.5 5.5M8.5 17H3v-5.5M3 17l5.5-5.5",
	chevron: "M5 7.5l5 5 5-5",
	busy: "M4 10h.1M10 10h.1M16 10h.1",
	lock: "M4.5 9h11v8h-11zM7 9V6.5a3 3 0 0 1 6 0V9",
	// Auto, Ask and Yolo.
	shield: "M10 2.5l6.5 2.5v4.5c0 4-2.8 6.8-6.5 8-3.7-1.2-6.5-4-6.5-8V5zM7 9.8l2.2 2.2 3.8-4",
	hand: "M6.5 11V4.8a1.3 1.3 0 0 1 2.6 0V9m0-1V3.8a1.3 1.3 0 0 1 2.6 0V9m0-.5V4.8a1.3 1.3 0 0 1 2.6 0v6.4c0 3.7-2.2 6.3-5.3 6.3-2.3 0-3.7-1.1-5-3.2L2.5 11a1.4 1.4 0 0 1 2.2-1.6L6.5 11.5",
	bolt: "M11 2L4 11.5h5L8.5 18 16 8.5h-5z",
	stop: "M6 6h8v8H6z",
	person: "M10 10a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM3.5 17a6.5 5 0 0 1 13 0",
};

export type IconName = keyof typeof PATHS;

/** A drawing beside a word, or in a button that has a name of its own: never read aloud. */
export function Icon({ name }: { name: IconName }) {
	return (
		<svg className={look.icon} viewBox="0 0 20 20" aria-hidden="true">
			<path d={PATHS[name]} />
		</svg>
	);
}
