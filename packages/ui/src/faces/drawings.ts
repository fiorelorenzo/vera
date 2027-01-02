/* The characters, drawn for Vera. Each is a silhouette of its own with a material, a light and one feature.
 * A drawing is made for a level of detail: 0 for a small face (shape and eyes), 1 for a medium one, 2 for a large one.
 * Colours are never written here: a class takes them from the agent's colour, in `Face.module.css`. */
import type { Character } from "@vera/client";

export type Detail = 0 | 1 | 2;
type Dot = [x: number, y: number, r: number];
type Stop = [colour: string, at: number, alpha?: number];
/** The two eyes of a drawing: their middles and their size, in the drawing's square of 100. */
export type Eyes = {
	l: [number, number];
	r: [number, number];
	rx: number;
	ry: number;
	/** The right eye, as a share of the left one. */
	second?: number;
	/** How much larger both are in a small face. */
	small?: number;
	kind?: "round" | "squircle" | "dome" | "box" | "facet";
};
export type Drawing = {
	eyes: Eyes;
	/** The eyes of an animal have an amber ring in place of a white. */
	animal?: boolean;
	/** How much the body follows the gaze. */
	lean?: number;
	/** The light of the body where it is lit from a point: a lid over it is painted with the same. */
	light?: [x: number, y: number, r: number];
	/** What a shut eye is covered with, in a face drawn once: the colour around the eye. */
	lid?: "fa" | "fh" | "fs";
	draw: (u: string, lod: Detail) => { defs?: string; back?: string; body?: string; front?: string };
};

const LIT: Stop[] = [
	["s-hi", 0],
	["s-mid", 0.52],
	["s-lo", 1],
];
const DOTS = (list: Dot[], cls: string, extra = "") =>
	list.map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" class="${cls}" ${extra}/>`).join("");
const LINES = (list: string[], cls: string, width: number, extra = "") =>
	list.map((d) => `<path d="${d}" class="line ${cls}" stroke-width="${width}" ${extra}/>`).join("");

/* The light on a solid thing: from the top left, with the colour deepening to the bottom right. */
export const radial = (id: string, cx: number, cy: number, r: number, stops: Stop[] = LIT) =>
	`<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${cx}" cy="${cy}" r="${r}">${stops
		.map(
			([cls, at, alpha]) =>
				`<stop offset="${at}" class="${cls}"${alpha === undefined ? "" : ` stop-opacity="${alpha}"`}/>`,
		)
		.join("")}</radialGradient>`;
const linear = (id: string, [x1, y1, x2, y2]: [number, number, number, number], stops: Stop[]) =>
	`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${stops
		.map(
			([cls, at, alpha]) =>
				`<stop offset="${at}" class="${cls}"${alpha === undefined ? "" : ` stop-opacity="${alpha}"`}/>`,
		)
		.join("")}</linearGradient>`;
const clip = (id: string, d: string) => `<clipPath id="${id}"><path d="${d}"/></clipPath>`;
/* A solid body: one flat colour at the smallest size, lit above it. */
const solid = (u: string, lod: Detail, d: string, light: [number, number, number] = [34, 30, 78]) =>
	lod
		? { defs: radial(`${u}g`, ...light), body: `<path d="${d}" fill="url(#${u}g)"/>` }
		: { defs: "", body: `<path d="${d}" class="fa"/>` };

const PEBBLE = "M5 66C3 48 17 31 39 27C58 23 78 29 89 43C99 56 98 74 85 83C74 91 57 92 42 91C19 90 6 82 5 66Z";
const pebble: Drawing = {
	light: [30, 34, 86],
	eyes: { l: [34.5, 54], r: [64, 51], rx: 12, ry: 12.5, second: 0.9, small: 1.16 },
	draw(u, lod) {
		const b = solid(u, lod, PEBBLE, pebble.light);
		if (!lod)
			return {
				body: `${b.body}<path d="M64 81C74 79 81 73 85 63" class="line sw" stroke-width="7" opacity=".9"/>`,
			};
		let texture = `<path d="M63 82C73 80 82 73 86 62" class="line sw" stroke-width="5" opacity=".9"/><path d="M73 84C79 82 84 78 87 73" class="line sw" stroke-width="2.4" opacity=".8"/>`;
		if (lod > 1) {
			texture +=
				DOTS(
					[
						[18, 52, 1.3],
						[24, 68, 0.8],
						[47, 35, 1.1],
						[80, 58, 1.5],
						[84, 74, 0.9],
						[29, 38, 0.8],
						[52, 73, 1.2],
						[74, 37, 0.9],
						[14, 63, 0.7],
						[62, 68, 0.7],
						[90, 55, 0.8],
						[40, 70, 0.6],
						[68, 84, 1.1],
						[33, 87, 1],
					],
					"fd",
					'opacity=".55"',
				) +
				DOTS(
					[
						[21, 59, 0.9],
						[57, 31, 1],
						[77, 49, 0.7],
						[45, 66, 0.7],
						[87, 66, 1.1],
						[26, 84, 0.8],
						[70, 71, 0.6],
						[12, 70, 1],
					],
					"fw",
					'opacity=".8"',
				) +
				LINES(["M64 85C75 83 85 75 89 64"], "sd", 0.9, 'opacity=".4"');
		}
		return {
			defs: b.defs + clip(`${u}c`, PEBBLE),
			body: `${b.body}<g clip-path="url(#${u}c)">${texture}</g><ellipse cx="31" cy="38" rx="17" ry="7.5" transform="rotate(-23 31 38)" class="fw" opacity=".3"/>`,
		};
	},
};

const DROP =
	"M57 4C55 14 61 21 69 30C80 42 88 53 88 65C88 83 71 96 50 96C29 96 12 83 12 65C12 47 28 35 41 25C50 18 56 12 57 4Z";
const drop: Drawing = {
	lid: "fh",
	eyes: { l: [36.5, 60], r: [63.5, 60], rx: 10.4, ry: 14, small: 1.14 },
	draw(u, lod) {
		if (!lod)
			return {
				body: `<path d="${DROP}" class="fa"/><path d="M21 62C22 52 30 44 40 37" class="line sw" stroke-width="7"/>`,
			};
		const defs =
			linear(
				`${u}g`,
				[50, 8, 50, 96],
				[
					["s-mid", 0, 0.92],
					["s-mid", 0.45, 0.7],
					["s-hi", 1, 0.95],
				],
			) +
			radial(`${u}h`, 50, 90, 34, [
				["s-white", 0, 0.9],
				["s-white", 1, 0],
			]) +
			clip(`${u}c`, DROP);
		let inside = `<ellipse cx="50" cy="90" rx="34" ry="18" fill="url(#${u}h)"/>`;
		inside += `<g class="feat">${DOTS(
			[
				[73, 81, 4.2],
				[25, 80, 2.6],
			],
			"line sw",
			'stroke-width="1.6" opacity=".95"',
		)}${
			lod > 1
				? DOTS([[81, 70, 1.9]], "line sw", 'stroke-width="1.2"') +
					DOTS(
						[
							[71.6, 79.6, 1.1],
							[24.2, 79, 0.8],
						],
						"fw",
					)
				: ""
		}</g>`;
		if (lod > 1)
			inside += `<path d="M18 72C24 88 38 94 50 94C64 94 78 87 83 74C76 84 64 89 50 89C37 89 25 83 18 72Z" class="fd" opacity=".28"/>`;
		return {
			defs,
			body:
				`<path d="${DROP}" fill="url(#${u}g)"/><g clip-path="url(#${u}c)">${inside}</g>` +
				`<path d="${DROP}" class="line sl" stroke-width="1.8" opacity=".75"/>` +
				LINES(["M20 62C20 50 29 42 39 35"], "sw", 4.6, 'opacity=".92"') +
				(lod > 1
					? LINES(["M44 31C47 28.5 49 27 51 25"], "sw", 2.6, 'opacity=".9"') +
						LINES(["M80 66C80 74 76 80 70 85"], "sw", 2, 'opacity=".55"')
					: ""),
		};
	},
};

const BALL = "M50 8C74 8 91 26 91 49C91 73 74 90 50 90C26 90 9 73 9 49C9 26 26 8 50 8Z";
const yarn: Drawing = {
	light: [36, 28, 72],
	eyes: { l: [34.5, 45], r: [65, 45], rx: 13, ry: 13, small: 1.1 },
	draw(u, lod) {
		const b = solid(u, lod, BALL, yarn.light);
		const thread = `<g transform="translate(78 80)"><g class="feat"><g transform="translate(-78 -80)"><path d="M72 82C84 84 96 82 94 91C92 99 78 94 66 95" class="line sa" stroke-width="${lod ? 4.2 : 7}"/></g></g></g>`;
		if (!lod) {
			return {
				back: thread,
				body: `${b.body}<path d="M14 66C38 56 66 66 82 82M12 40C28 18 54 10 78 20" class="line sd" stroke-width="5" opacity=".55"/>`,
			};
		}
		const wraps = [
			"M6 62C30 52 62 62 84 88",
			"M8 72C28 64 54 74 70 96",
			"M10 52C36 40 74 50 94 72",
			"M8 38C20 14 52 2 84 20",
			"M12 30C34 10 66 10 94 38",
			"M22 14C50 18 82 40 90 76",
		];
		const fine = [
			"M6 57C30 47 66 56 89 82",
			"M9 67C29 58 58 68 77 93",
			"M13 46C38 35 74 44 95 65",
			"M9 44C22 20 52 8 88 27",
			"M17 22C40 6 72 10 93 31",
			"M31 10C58 18 84 42 93 66",
			"M30 88C22 76 14 70 6 70",
			"M46 93C38 82 24 76 10 78",
		];
		return {
			back: thread,
			defs: b.defs + clip(`${u}c`, BALL),
			body:
				`${b.body}<g clip-path="url(#${u}c)">` +
				LINES(wraps, "sd", 2.4, 'opacity=".42"') +
				LINES(
					wraps.map((d) => d),
					"sh",
					1.4,
					'opacity=".9" transform="translate(1.6 -2)"',
				) +
				(lod > 1
					? LINES(fine, "sd", 0.9, 'opacity=".35"') + LINES(fine, "sh", 0.7, 'opacity=".8" transform="translate(-1 2)"')
					: "") +
				`</g>`,
		};
	},
};

const GEM = "M47 3L70 23L72 35L87 27L96 55L81 87L53 97L23 89L6 64L13 40L27 45L25 23Z";
const crystal: Drawing = {
	eyes: { l: [36, 59], r: [65, 56], rx: 12.5, ry: 11, kind: "facet", small: 1.14 },
	lean: 0.6,
	draw(u, lod) {
		if (!lod) {
			return { body: `<path d="${GEM}" class="fa"/><path d="M47 3L25 23L27 45L6 64L23 89L36 74L34 42Z" class="fh"/>` };
		}
		const facets = [
			["M47 3L25 23L36 40L49 29Z", "fs"],
			["M47 3L70 23L62 38L49 29Z", "fh"],
			["M25 23L27 45L36 40Z", "fa"],
			["M13 40L27 45L19 66L6 64Z", "fh"],
			["M27 45L36 40L33 72L19 66Z", "fh"],
			["M70 23L72 35L62 38Z", "fl"],
			["M72 35L87 27L80 50L62 38Z", "fh"],
			["M87 27L96 55L80 50Z", "fa"],
			["M96 55L81 87L71 74L80 50Z", "fl"],
			["M81 87L53 97L56 82L71 74Z", "fd"],
			["M53 97L23 89L34 75L56 82Z", "fl"],
			["M23 89L6 64L19 66L33 72L34 75Z", "fa"],
		];
		return {
			body:
				`<path d="${GEM}" class="fa"/>` +
				facets.map(([d, c]) => `<path d="${d}" class="${c}"/>`).join("") +
				(lod > 1
					? LINES(
							[
								"M47 3L49 29L36 40L33 72L56 82L71 74L80 50L62 38L49 29",
								"M25 23L36 40L27 45L19 66L33 72",
								"M70 23L62 38L72 35L80 50L96 55",
							],
							"sw",
							0.7,
							'opacity=".55"',
						)
					: "") +
				`<path d="${GEM}" class="line sl" stroke-width="1"/>`,
			front:
				lod > 1
					? `<g transform="translate(32 22)"><g class="feat"><g transform="translate(-32 -22)"><path d="M32 12C33 19 35 21 42 22C35 23 33 25 32 32C31 25 29 23 22 22C29 21 31 19 32 12Z" class="fw"/></g></g></g>`
					: "",
		};
	},
};

const BARREL = "M29 17H71C87 27 94 40 94 53C94 68 85 79 71 86H29C15 79 6 68 6 53C6 40 13 27 29 17Z";
const lantern: Drawing = {
	lid: "fs",
	eyes: { l: [36, 52], r: [64, 52], rx: 10, ry: 14, small: 1.16 },
	draw(u, lod) {
		const caps =
			`<rect x="31" y="9" width="38" height="10" rx="3.5" class="fink"/><rect x="33" y="84" width="34" height="8" rx="3" class="fink"/>` +
			(lod ? `<path d="M43 10C43 1 57 1 57 10" class="line sink" stroke-width="3"/>` : "");
		if (!lod)
			return { body: `<path d="${BARREL}" class="fa"/><ellipse cx="50" cy="52" rx="26" ry="22" class="fs"/>${caps}` };
		const tassel =
			`<g transform="translate(50 92)"><g class="feat"><g transform="translate(-50 -92)"><path d="M50 91V95" class="line sink" stroke-width="2"/>` +
			`<path d="M45.5 95.5C45 99 44 102 43 104H57C56 102 55 99 54.5 95.5Z" class="fd"/>` +
			(lod > 1 ? LINES(["M47.5 97L46.5 103", "M50 97V103", "M52.5 97L53.5 103"], "sh", 0.8) : "") +
			`</g></g></g>`;
		const ribs = [
			"M10 38C34 46 66 46 90 38",
			"M6 53C34 62 66 62 94 53",
			"M10 69C34 77 66 77 90 69",
			"M19 25C38 31 62 31 81 25",
		];
		return {
			defs:
				radial(`${u}g`, 50, 52, 52, [
					["s-soft", 0],
					["s-mid", 0.62],
					["s-lo", 1],
				]) +
				radial(`${u}h`, 50, 53, 30, [
					["s-white", 0, 0.95],
					["s-white", 1, 0],
				]) +
				clip(`${u}c`, BARREL),
			back: tassel,
			body:
				`<path d="${BARREL}" fill="url(#${u}g)"/><ellipse class="glow" cx="50" cy="53" rx="34" ry="30" fill="url(#${u}h)"/>` +
				`<g clip-path="url(#${u}c)">` +
				LINES(ribs, "sd", 1.2, 'opacity=".38"') +
				LINES(ribs, "sw", 0.8, 'opacity=".75" transform="translate(0 1.4)"') +
				(lod > 1
					? LINES(
							[
								"M29 17C16 36 16 68 29 86",
								"M71 17C84 36 84 68 71 86",
								"M42 17C35 38 35 66 42 86",
								"M58 17C65 38 65 66 58 86",
							],
							"sd",
							0.6,
							'opacity=".22"',
						)
					: "") +
				`</g>${caps}${lod > 1 ? `<path d="M34 12H66" class="line sw" stroke-width="1.2" opacity=".35"/>` : ""}`,
		};
	},
};

const CLOUD =
	"M23 86C11 86 2 78 2 67C2 56 11 49 22 50C19 31 33 16 50 17C63 17 72 25 75 38C87 35 98 44 96 57C101 61 101 70 98 76C95 82 88 86 80 86Z";
const cloud: Drawing = {
	lid: "fa",
	eyes: { l: [35.5, 60], r: [65, 60], rx: 13.5, ry: 10.5, small: 1.12 },
	draw(u, lod) {
		if (!lod)
			return {
				body: `<path d="${CLOUD}" class="fa"/><path d="M28 45C27 31 38 23 50 24" class="line sh" stroke-width="7"/>`,
			};
		/* Relative to each puff, so that one gradient lights them all. */
		const puffs = `<radialGradient id="${u}p" cx=".38" cy=".3" r=".66"><stop offset="0" class="s-hi"/><stop offset="1" class="s-hi" stop-opacity="0"/></radialGradient>`;
		const rain = `<g class="rain">${(
			[
				[28, 98],
				[50, 101],
				[72, 98],
			] as const
		)
			.map(
				([x, y], i) =>
					`<path style="--i:${i}" d="M${x} ${y - 7}C${x + 2.5} ${y - 3} ${x + 3} ${y - 2} ${x + 3} ${y}A3 3 0 0 1 ${x - 3} ${y}C${x - 3} ${y - 2} ${x - 2.5} ${y - 3} ${x} ${y - 7}Z" class="fl"/>`,
			)
			.join("")}</g>`;
		return {
			defs:
				puffs +
				linear(
					`${u}g`,
					[50, 18, 50, 88],
					[
						["s-soft", 0],
						["s-mid", 0.62],
						["s-lo", 1],
					],
				) +
				clip(`${u}c`, CLOUD),
			back: rain,
			body:
				`<path d="${CLOUD}" fill="url(#${u}g)"/><g clip-path="url(#${u}c)">` +
				`<circle cx="46" cy="38" r="27" fill="url(#${u}p)"/><circle cx="18" cy="64" r="18" fill="url(#${u}p)"/><circle cx="84" cy="52" r="18" fill="url(#${u}p)"/>` +
				`<path d="M0 78C14 72 26 82 40 80C56 78 66 84 80 80C88 78 96 74 102 72V92H0Z" class="fl" opacity=".28"/>` +
				(lod > 1
					? LINES(
							["M31 34C35 28 42 24 50 24", "M79 43C84 43 89 46 90 51", "M9 63C10 59 14 56 18 56"],
							"sw",
							2.6,
							'opacity=".95"',
						) +
						DOTS(
							[
								[56, 25, 1.4],
								[92, 56, 1.1],
								[23, 57, 1.1],
							],
							"fw",
						)
					: "") +
				`</g>`,
		};
	},
};

const SHELL =
	"M37 93L34 84C17 78 5 61 5 45C5 40 9 34 15 34C14 25 22 19 30 21C32 12 43 9 50 15C57 9 68 12 70 21C78 19 86 25 85 34C91 34 95 40 95 45C95 61 83 78 66 84L63 93C55 96 45 96 37 93Z";
const shell: Drawing = {
	light: [40, 22, 82],
	eyes: { l: [35.5, 50], r: [64.5, 50], rx: 12, ry: 12, small: 1.14 },
	draw(u, lod) {
		const pearl = `<g transform="translate(50 85)"><g class="feat"><g transform="translate(-50 -85)"><circle cx="50" cy="85" r="${lod ? 7.5 : 10}" class="fs"/>${lod ? `<circle cx="47.6" cy="82.6" r="2.4" class="fw"/><circle cx="50" cy="85" r="7.5" class="line sl" stroke-width=".8"/>` : ""}</g></g></g>`;
		if (!lod) {
			return {
				body: `<path d="${SHELL}" class="fa"/><path d="M41 80L15 40M50 78V18M59 80L85 40" class="line sh" stroke-width="5"/>`,
				front: pearl,
			};
		}
		const b = solid(u, lod, SHELL, shell.light);
		const ribs = [
			"M42 84L11 37",
			"M45 82L22 24",
			"M48 81L37 15",
			"M50 81V15",
			"M52 81L63 15",
			"M55 82L78 24",
			"M58 84L89 37",
		];
		const bands = ["M50 11L14 33L42 82Z", "M50 11L37 12L46 80Z"];
		return {
			defs: b.defs + clip(`${u}c`, SHELL),
			body:
				`${b.body}<g clip-path="url(#${u}c)">` +
				LINES(ribs, "sh", 3.6, 'opacity=".85"') +
				LINES(ribs, "sl", 1, 'opacity=".5" transform="translate(2.2 0)"') +
				(lod > 1
					? LINES(
							["M7 52C22 30 78 30 93 52", "M13 66C28 48 72 48 87 66", "M24 77C36 65 64 65 76 77"],
							"sd",
							0.7,
							'opacity=".28"',
						) + LINES(["M10 44C24 20 76 20 90 44"], "sw", 1.2, 'opacity=".6"')
					: "") +
				`</g><path d="M36 84C44 88 56 88 64 84L63 93C55 96 45 96 37 93Z" class="fl"/>`,
			front: pearl,
		};
	},
};

/* A sea urchin: needles of two lengths around a smooth middle. */
const needles = (count: number, from: number, to: number, turn = 0) =>
	Array.from({ length: count }, (_, i) => {
		const a = turn + (2 * Math.PI * i) / count;
		const at = (r: number) => `${(50 + Math.cos(a) * r).toFixed(1)} ${(51 + Math.sin(a) * r).toFixed(1)}`;
		return `M${at(from)}L${at(to)}`;
	}).join("");
const urchin: Drawing = {
	light: [38, 38, 46],
	eyes: { l: [36.5, 50], r: [63.5, 50], rx: 11.4, ry: 11.4, small: 1.12 },
	draw(u, lod) {
		if (!lod)
			return {
				body: `<path d="${needles(12, 26, 47, -Math.PI / 2)}" class="line sa" stroke-width="7.5"/><circle cx="50" cy="51" r="33" class="fa"/>`,
			};
		const pores: Dot[] = [];
		if (lod > 1) {
			for (let i = 0; i < 34; i++) {
				const a = i * 2.39996;
				const r = 22 + ((i * 7) % 11);
				const y = 51 + Math.sin(a) * r;
				if (Math.abs(y - 50) > 13 || r > 29)
					pores.push([+(50 + Math.cos(a) * r).toFixed(1), +y.toFixed(1), i % 3 ? 0.8 : 1.3]);
			}
		}
		return {
			defs: radial(`${u}g`, 38, 38, 46),
			body:
				`<g transform="translate(50 51)"><g class="spin"><g transform="translate(-50 -51)">` +
				`<path d="${needles(28, 28, 50, -Math.PI / 2)}" class="line sd" stroke-width="2.2"/>` +
				`<path d="${needles(28, 28, 43, -Math.PI / 2 + Math.PI / 28)}" class="line sl" stroke-width="3.4"/>` +
				(lod > 1
					? `<path d="${needles(56, 30, 39, -Math.PI / 2 + Math.PI / 56)}" class="line sh" stroke-width="1"/>`
					: "") +
				`</g></g></g><circle cx="50" cy="51" r="33" fill="url(#${u}g)"/>` +
				DOTS(pores, "fd", 'opacity=".4"') +
				DOTS(
					pores.map(([x, y, r]) => [x - 0.5, y - 0.6, r * 0.5]),
					"fs",
				),
		};
	},
};

const JAR =
	"M34 7H66C70 7 71 9 71 12C71 15 69 16.5 65 17L63 25C80 31 92 46 92 63C92 83 75 96 50 96C25 96 8 83 8 63C8 46 20 31 37 25L35 17C31 16.5 29 15 29 12C29 9 30 7 34 7Z";
const jar: Drawing = {
	eyes: { l: [35, 61], r: [65, 61], rx: 12.5, ry: 12, kind: "dome", small: 1.12 },
	draw(u, lod) {
		/* The glaze over the clay, ending in its drips. */
		const glaze =
			"M0 0H100V70C94 71 92 84 86 83C80 82 82 72 76 73C70 74 72 80 66 80C60 80 62 72 54 73C46 74 49 88 42 88C35 88 38 74 30 73C22 72 22 78 15 76C8 74 8 68 0 68Z";
		const topGlaze =
			"M29 7H71V18C68 19 68 28 64 28C60 28 61 21 56 21C51 21 53 33 48 33C43 33 45 22 40 22C36 22 36 26 33 25C30 24 31 18 29 17Z";
		if (!lod)
			return {
				defs: clip(`${u}c`, JAR),
				body: `<path d="${JAR}" class="fs"/><g clip-path="url(#${u}c)"><path d="${glaze}" class="fa"/></g>`,
			};
		return {
			defs:
				radial(`${u}g`, 33, 42, 72) +
				linear(
					`${u}k`,
					[8, 70, 92, 96],
					[
						["s-soft", 0],
						["s-clay", 1],
					],
				) +
				clip(`${u}c`, JAR),
			body:
				`<path d="${JAR}" fill="url(#${u}k)"/><g clip-path="url(#${u}c)"><path d="${glaze}" fill="url(#${u}g)"/>` +
				`<path d="${topGlaze}" class="fd"/>` +
				(lod > 1
					? DOTS(
							[
								[22, 84, 0.9],
								[29, 90, 0.7],
								[62, 88, 0.9],
								[74, 84, 0.7],
								[55, 92, 0.6],
								[80, 80, 0.8],
								[36, 93, 0.6],
								[68, 93, 0.5],
								[16, 80, 0.6],
							],
							"fd",
							'opacity=".6"',
						) +
						LINES(["M12 63C12 50 21 38 35 31"], "sw", 5, 'opacity=".4"') +
						LINES(["M31 10H52"], "sw", 1.4, 'opacity=".6"') +
						DOTS(
							[
								[17, 70, 1.6],
								[45, 29, 1],
							],
							"fw",
							'opacity=".75"',
						)
					: LINES(["M13 62C13 50 22 39 35 32"], "sw", 5, 'opacity=".4"')) +
				`</g>`,
		};
	},
};

const FLAME =
	"M53 2C57 18 74 25 82 43C84 38 84 34 83 30C93 42 95 55 94 65C92 85 74 97 50 97C24 97 7 83 7 62C7 48 15 39 24 33C24 41 28 47 34 49C31 31 42 14 53 2Z";
const flame: Drawing = {
	lid: "fs",
	eyes: { l: [36, 66], r: [64, 66], rx: 10.5, ry: 13.5, small: 1.14 },
	draw(u, lod) {
		if (!lod)
			return {
				body: `<path d="${FLAME}" class="fa"/><path d="M50 38C58 50 78 58 78 72C78 87 65 94 50 94C35 94 22 87 22 72C22 58 42 50 50 38Z" class="fs"/>`,
			};
		return {
			defs:
				linear(
					`${u}g`,
					[50, 4, 50, 97],
					[
						["s-lo", 0],
						["s-mid", 0.55],
						["s-mid", 1],
					],
				) +
				radial(`${u}h`, 50, 80, 34, [
					["s-white", 0],
					["s-soft", 0.6],
					["s-hi", 1],
				]),
			body:
				`<g transform="translate(50 96)"><g class="flicker"><g transform="translate(-50 -96)"><path d="${FLAME}" fill="url(#${u}g)"/></g></g></g>` +
				`<g transform="translate(50 96)"><g class="flicker slow"><g transform="translate(-50 -96)"><path d="M49 25C54 40 82 49 82 70C82 86 68 94 50 94C32 94 18 85 18 69C18 57 26 50 33 47C33 55 38 58 42 58C39 45 43 35 49 25Z" class="fh"/></g></g></g>` +
				`<path d="M52 48C58 58 76 63 76 77C76 89 64 93.5 50 93.5C36 93.5 24 89 24 77C24 65 44 60 52 48Z" fill="url(#${u}h)"/>`,
			front:
				lod > 1
					? `<g class="embers">${DOTS(
							[
								[22, 18, 2.4],
								[80, 12, 1.8],
								[30, 7, 1.3],
							],
							"fa",
						)}</g>`
					: "",
		};
	},
};

const BOAT = "M50 3L71 46L99 42L79 95H21L1 42L29 46Z";
const boat: Drawing = {
	lid: "fa",
	eyes: { l: [34.5, 67], r: [65.5, 67], rx: 11.5, ry: 11, kind: "box", small: 1.14 },
	lean: 1.1,
	draw(u, lod) {
		if (!lod) return { body: `<path d="${BOAT}" class="fa"/><path d="M50 3L50 46L29 46Z" class="fh"/>` };
		const grid =
			Array.from({ length: 11 }, (_, i) => `M${i * 10} 0V100`).join("") +
			Array.from({ length: 10 }, (_, i) => `M0 ${i * 10 + 6}H100`).join("");
		return {
			defs: clip(`${u}c`, BOAT),
			body:
				`<path d="${BOAT}" class="fa"/><g clip-path="url(#${u}c)">` +
				(lod > 1 ? `<path d="${grid}" class="line sw" stroke-width=".7" opacity=".55"/>` : "") +
				`<path d="M50 3L50 52L26 52Z" class="fh"/><path d="M50 3L74 52L50 52Z" class="fl" opacity=".55"/>` +
				`<path d="M1 42L29 46L21 95Z" class="fl" opacity=".6"/><path d="M99 42L71 46L79 95Z" class="fh" opacity=".85"/>` +
				`<path d="M1 42L37 52H63L99 42L95 54L64 58H36L5 54Z" class="fs"/>` +
				(lod > 1 ? LINES(["M29 46L21 95", "M71 46L79 95", "M50 6V46"], "sd", 1, 'opacity=".4"') : "") +
				`</g>`,
		};
	},
};

const MAGNET =
	"M7 92V47C7 22 26 5 50 5C74 5 93 22 93 47V92C93 95 91 96 88 96H70C67 96 66 95 66 92V54C66 45 59 39 50 39C41 39 34 45 34 54V92C34 95 33 96 30 96H12C9 96 7 95 7 92Z";
const magnet: Drawing = {
	light: [32, 24, 84],
	eyes: { l: [33.5, 25], r: [66.5, 25], rx: 11.8, ry: 12.4, small: 1.08 },
	lean: 0.7,
	draw(u, lod) {
		const poles = `M7 72H34V92C34 95 33 96 30 96H12C9 96 7 95 7 92ZM66 72H93V92C93 95 91 96 88 96H70C67 96 66 95 66 92Z`;
		if (!lod) return { body: `<path d="${MAGNET}" class="fa"/><path d="${poles}" class="fmetal"/>` };
		const b = solid(u, lod, MAGNET, magnet.light);
		return {
			defs:
				b.defs +
				linear(
					`${u}m`,
					[7, 0, 34, 0],
					[
						["s-metal-hi", 0],
						["s-white", 0.35],
						["s-metal", 1],
					],
				) +
				linear(
					`${u}n`,
					[66, 0, 93, 0],
					[
						["s-metal-hi", 0],
						["s-white", 0.35],
						["s-metal", 1],
					],
				),
			body:
				b.body +
				`<path d="M7 72H34V92C34 95 33 96 30 96H12C9 96 7 95 7 92Z" fill="url(#${u}m)"/><path d="M66 72H93V92C93 95 91 96 88 96H70C67 96 66 95 66 92Z" fill="url(#${u}n)"/>` +
				LINES(["M13 68C13 58 13 52 13 46C13 31 22 19 33 14"], "sw", 3.6, 'opacity=".55"') +
				(lod > 1
					? LINES(["M7 72H34", "M66 72H93"], "sd", 1.4, 'opacity=".7"') +
						LINES(["M88 47V68", "M60 40C66 44 69 49 69 55V68"], "sd", 1.4, 'opacity=".3"') +
						DOTS(
							[
								[20.5, 84, 2.2],
								[79.5, 84, 2.2],
							],
							"fmetal-lo",
						)
					: ""),
			front: `<g class="spark-arc"><path d="M36 84L43 79L46 87L54 80L57 88L64 83" class="line sl" stroke-width="${lod > 1 ? 2.2 : 3}" stroke-linejoin="round"/></g>`,
		};
	},
};

const OWL =
	"M12 4C22 14 34 18 50 18C66 18 78 14 88 4C92 16 91 26 88 34C94 44 95 54 93 64C89 84 72 96 50 96C28 96 11 84 7 64C5 54 6 44 12 34C9 26 8 16 12 4Z";
const owl: Drawing = {
	animal: true,
	lid: "fs",
	eyes: { l: [33, 45], r: [67, 45], rx: 13, ry: 13, small: 1.1 },
	draw(u, lod) {
		if (!lod) return { body: `<path d="${OWL}" class="fa"/><path d="M45 56L55 56L50 66Z" class="fink"/>` };
		const b = solid(u, lod, OWL, [38, 30, 76]);
		const scallop = (y: number, from: number, to: number) => {
			let d = `M${from} ${y}`;
			for (let x = from; x < to; x += 10) d += `q5 8 10 0`;
			return d;
		};
		return {
			defs: b.defs + clip(`${u}c`, OWL),
			body:
				`${b.body}<g clip-path="url(#${u}c)"><ellipse cx="50" cy="86" rx="27" ry="24" class="fs"/>` +
				LINES([scallop(70, 30, 70), scallop(78, 35, 65), scallop(86, 30, 70)], "sl", lod > 1 ? 1.4 : 2) +
				(lod > 1
					? LINES(
							[
								"M9 58C18 64 20 78 20 90",
								"M91 58C82 64 80 78 80 90",
								"M7 66C13 72 14 80 13 88",
								"M93 66C87 72 86 80 87 88",
							],
							"sd",
							1.4,
							'opacity=".5"',
						)
					: "") +
				`</g><circle cx="33" cy="45" r="18.5" class="fs"/><circle cx="67" cy="45" r="18.5" class="fs"/>` +
				(lod > 1
					? `<circle cx="33" cy="45" r="16" class="line sh" stroke-width="1.2" stroke-dasharray="1.6 2.4"/><circle cx="67" cy="45" r="16" class="line sh" stroke-width="1.2" stroke-dasharray="1.6 2.4"/>`
					: "") +
				`<path d="M44.5 58C47 56.5 53 56.5 55.5 58L50 68Z" class="fyellow"/>`,
		};
	},
};
const PUFF = "M50 14C74 14 90 32 90 54C90 77 73 92 50 92C27 92 10 77 10 54C10 32 26 14 50 14Z";
const puffer: Drawing = {
	light: [36, 30, 72],
	animal: true,
	eyes: { l: [34, 46], r: [66, 46], rx: 11, ry: 11, small: 1.18 },
	draw(u, lod) {
		const fins =
			`<g transform="translate(12 60)"><g class="fin"><g transform="translate(-12 -60)"><path d="M14 58C6 48 -2 50 0 56C2 60 0 64 -1 68C4 74 12 68 15 64Z" class="fl"/></g></g></g>` +
			`<g transform="translate(88 60)"><g class="fin other"><g transform="translate(-88 -60)"><path d="M86 58C94 48 102 50 100 56C98 60 100 64 101 68C96 74 88 68 85 64Z" class="fl"/></g></g></g>`;
		const crest = `<path d="M38 18C40 6 48 2 52 3C51 8 56 10 63 8C64 13 62 18 60 19Z" class="fl"/>`;
		if (!lod)
			return {
				back: fins + crest,
				body: `<path d="${PUFF}" class="fa"/><ellipse cx="50" cy="78" rx="24" ry="13" class="fs"/>`,
			};
		const b = solid(u, lod, PUFF, puffer.light);
		return {
			defs: b.defs + clip(`${u}c`, PUFF),
			back: fins + crest,
			body:
				`${b.body}<g clip-path="url(#${u}c)"><ellipse cx="50" cy="88" rx="38" ry="24" class="fs"/>` +
				DOTS(
					[
						[25, 28, 3],
						[36, 22, 1.8],
						[68, 23, 2.6],
						[78, 33, 1.8],
						[18, 40, 1.6],
						[84, 46, 2.4],
						[52, 24, 1.4],
					],
					"fd",
					'opacity=".5"',
				) +
				(lod > 1 ? LINES(["M30 76l2 3 2-3M44 80l2 3 2-3M58 80l2 3 2-3M70 75l2 3 2-3"], "sl", 1.2) : "") +
				`</g><path d="M42 66C46 71 54 71 58 66C56 74 44 74 42 66Z" class="fink"/>`,
		};
	},
};
const WINGS =
	"M50 30C58 14 80 4 95 10C100 26 95 42 82 50C94 58 96 74 88 86C74 90 62 82 58 72C56 84 44 84 42 72C38 82 26 90 12 86C4 74 6 58 18 50C5 42 0 26 5 10C20 4 42 14 50 30Z";
const moth: Drawing = {
	animal: true,
	lid: "fs",
	eyes: { l: [38, 47], r: [62, 47], rx: 10, ry: 11, small: 1.22 },
	draw(u, lod) {
		const body = `<path d="M50 22C65 22 71 36 70 50C69 72 61 92 50 92C39 92 31 72 30 50C29 36 35 22 50 22Z"`;
		const antennae = lod
			? `<g transform="translate(44 24)"><g class="fin"><g transform="translate(-44 -24)">${LINES(["M44 24C40 14 33 8 24 5", "M37 13l-2 6M31 8l-2 6M26 6l-1 5M38 13l4-5M32 8l3-4"], "sd", 1.8)}</g></g></g><g transform="translate(56 24)"><g class="fin other"><g transform="translate(-56 -24)">${LINES(["M56 24C60 14 67 8 76 5", "M63 13l2 6M69 8l2 6M74 6l1 5M62 13l-4-5M68 8l-3-4"], "sd", 1.8)}</g></g></g>`
			: "";
		if (!lod) return { back: `<path d="${WINGS}" class="fa"/>`, body: `${body} class="fs"/>` };
		return {
			defs:
				radial(`${u}g`, 50, 44, 56, [
					["s-soft", 0],
					["s-mid", 0.55],
					["s-lo", 1],
				]) +
				radial(`${u}h`, 44, 36, 48, [
					["s-white", 0],
					["s-soft", 1],
				]),
			back:
				antennae +
				`<g transform="translate(50 55)"><g class="wings"><g transform="translate(-50 -55)"><path d="${WINGS}" fill="url(#${u}g)"/>` +
				DOTS(
					[
						[18, 24, 7],
						[82, 24, 7],
					],
					"fink",
				) +
				DOTS(
					[
						[18, 24, 4],
						[82, 24, 4],
					],
					"fyellow",
				) +
				DOTS(
					[
						[19.5, 22.5, 1.6],
						[83.5, 22.5, 1.6],
					],
					"fw",
				) +
				(lod > 1
					? LINES(
							[
								"M40 40C28 30 18 30 9 34",
								"M40 60C28 62 18 70 13 80",
								"M60 40C72 30 82 30 91 34",
								"M60 60C72 62 82 70 87 80",
							],
							"sh",
							1.6,
						) +
						DOTS(
							[
								[18, 76, 2.4],
								[24, 82, 1.6],
								[82, 76, 2.4],
								[76, 82, 1.6],
								[10, 16, 1.4],
								[90, 16, 1.4],
							],
							"fs",
						)
					: "") +
				`</g></g></g>`,
			body: `${body} fill="url(#${u}h)"/>`,
			front:
				lod > 1
					? LINES(["M37 66C45 70 55 70 63 66", "M39 74C45 77 55 77 61 74", "M42 82C47 84 53 84 58 82"], "sl", 1.6)
					: "",
		};
	},
};
const AXO = "M50 24C76 24 90 39 90 57C90 73 74 84 50 84C26 84 10 73 10 57C10 39 24 24 50 24Z";
const axolotl: Drawing = {
	light: [38, 34, 66],
	animal: true,
	eyes: { l: [31, 52], r: [69, 52], rx: 9.6, ry: 9.6, small: 1.22 },
	draw(u, lod) {
		const gill = (x: number, y: number, a: number) =>
			`<g transform="translate(${x} ${y}) rotate(${a})"><g class="fin"><path d="M0 -3.5C10 -6 20 -4 23 0C20 4 10 6 0 3.5Z" class="fl"/>${lod > 1 ? LINES(["M7 -4.6l3 -4M13 -4.8l3 -3.6M7 4.6l3 4M13 4.8l3 3.6"], "sl", 2.2) : ""}</g></g>`;
		const gills =
			gill(16, 40, 212) +
			gill(12, 53, 184) +
			gill(16, 66, 154) +
			gill(84, 40, -32) +
			gill(88, 53, -4) +
			gill(84, 66, 26);
		if (!lod)
			return {
				back: gills,
				body: `<path d="${AXO}" class="fa"/><path d="M42 68Q50 74 58 68" class="line sink" stroke-width="4"/>`,
			};
		const b = solid(u, lod, AXO, axolotl.light);
		return {
			defs: b.defs,
			back: gills,
			body:
				b.body +
				`<path d="M43 67Q50 73 57 67" class="line sink" stroke-width="2.4"/>` +
				`<ellipse cx="23" cy="66" rx="7" ry="4.2" class="fl" opacity=".45"/><ellipse cx="77" cy="66" rx="7" ry="4.2" class="fl" opacity=".45"/>` +
				(lod > 1
					? DOTS(
							[
								[42, 33, 1.6],
								[50, 30, 1.2],
								[58, 34, 1.4],
								[46, 38, 0.9],
							],
							"fd",
							'opacity=".4"',
						)
					: ""),
		};
	},
};

export const DRAWINGS: Record<Character, Drawing> = {
	pebble,
	drop,
	yarn,
	crystal,
	lantern,
	cloud,
	shell,
	urchin,
	jar,
	flame,
	boat,
	magnet,
	owl,
	puffer,
	moth,
	axolotl,
};
