import look from "./Icon.module.css";

const PATHS = {
	check: "M3 10.5l4.5 4.5L17 5",
	send: "M10 17V3M4 9l6-6 6 6",
	back: "M12.5 3.5L6 10l6.5 6.5",
	close: "M5 5l10 10M15 5L5 15",
	plus: "M10 3v14M3 10h14",
	search: "M9 3a6 6 0 1 1 0 12 6 6 0 0 1 0-12zM13.5 13.5L17 17",
	mic: "M10 2.5a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0V5A2.5 2.5 0 0 1 10 2.5zM5 9.5a5 5 0 0 0 10 0M10 14.5v3",
	warning: "M10 3l8 14H2zM10 8.5v3.5M10 14.5v.1",
	offline: "M3 3l14 14M2.5 8a11 11 0 0 1 4-2.6M17.5 8A11 11 0 0 0 9 5.1M5.5 11.5a7 7 0 0 1 3-1.7M10 15.5v.1",
	expand: "M11.5 3H17v5.5M17 3l-5.5 5.5M8.5 17H3v-5.5M3 17l5.5-5.5",
	chevron: "M5 7.5l5 5 5-5",
	lock: "M4.5 9h11v8h-11zM7 9V6.5a3 3 0 0 1 6 0V9",
	finger:
		"M5 8.5a5.5 5.5 0 0 1 10 0M4 13c.5-1 .5-2 .5-3M7 16.5c1-1.8 1-4 1-6a2 2 0 0 1 4 0c0 2.5-.3 5-1.5 7M13.5 15.5c.5-1.5.8-3 .8-5",
	// Auto, Ask and Yolo.
	shield: "M10 2.5l6.5 2.5v4.5c0 4-2.8 6.8-6.5 8-3.7-1.2-6.5-4-6.5-8V5zM7 9.8l2.2 2.2 3.8-4",
	hand: "M6.5 11V4.8a1.3 1.3 0 0 1 2.6 0V9m0-1V3.8a1.3 1.3 0 0 1 2.6 0V9m0-.5V4.8a1.3 1.3 0 0 1 2.6 0v6.4c0 3.7-2.2 6.3-5.3 6.3-2.3 0-3.7-1.1-5-3.2L2.5 11a1.4 1.4 0 0 1 2.2-1.6L6.5 11.5",
	bolt: "M11 2L4 11.5h5L8.5 18 16 8.5h-5z",
	edit: "M13 3.500l3.500 3.500L7 16.500H3.500V13zM11 5.500l3.500 3.500",
	unlink:
		"M8.500 11.500l3-3M11 5l1.500-1.500a2.800 2.800 0 0 1 4 4L15 9M9 15l-1.500 1.500a2.800 2.800 0 0 1-4-4L5 11M4 4l1.500 1.500M16 16l-1.500-1.500",
	renew:
		"M16.500 8a6.800 6.800 0 0 0-12.600-.5M3.500 3.500v4h4M3.500 12a6.800 6.800 0 0 0 12.600.5M16.500 16.500v-4h-4",
	external: "M11.500 3.500h5v5M16.500 3.500l-7 7M14 11.500v5H3.500V6h5",
	key: "M13 11.500a4 4 0 1 0-3.800-2.800L3.500 14.500v2h3v-2h2v-2h2l.8-.8c.5.2 1.1.3 1.700.3zM13.500 6.500h.1",
	copy: "M7 7h9.500v9.500H7zM13 7V3.500H3.500V13H7",
	changes: "M5 2.500h7l3.500 3.500v11.500H5zM8 8.500h4M10 6.500v4M8 13.500h4",
	file: "M5 2.500h6.500L15.500 6.500v11H5zM11.500 2.500v4h4",
	save: "M10 3v10M5.500 9l4.500 4.500L14.500 9M4 17h12",
	stop: "M6 6h8v8H6z",
	jobs: "M4 5h.1M8 5h8M4 10h.1M8 10h8M4 15h.1M8 15h8",
	gear: "M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4",
	laptop: "M4 4.5h12v9H4zM1.8 16h16.4",
	folder: "M2.5 4.5h5l2 2.5h8v8.5h-15z",
	phone: "M6 2.5h8v15H6zM9 14.5h2",
	server: "M3 3.5h14V9H3zM3 11h14v5.5H3zM6 6.2h.1M6 13.7h.1",
	leave: "M8 3H3.5v14H8M13 6l4 4-4 4M17 10H7.5",
	trash: "M3.5 5.5h13M8 5.5v-2h4v2M5.5 5.5l1 11h7l1-11M8.5 8.5v5M11.5 8.5v5",
	undo: "M7 4L3 8l4 4M3 8h9a5 5 0 0 1 0 10H9",
	down: "M10 3v14M4 11l6 6 6-6",
	clock: "M10 2.5a7.5 7.5 0 1 1 0 15a7.5 7.5 0 1 1 0-15zM10 5.5V10l3 2",
	forward: "M3 10h14M11 4l6 6-6 6",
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
