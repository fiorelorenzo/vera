import { useId, useState } from "react";
import look from "./Face.module.css";
import { useWords, words } from "./language";

export const COLOURS = ["yellow", "blue", "coral", "green", "pink", "cyan", "sand", "olive"] as const;
export type AgentColour = (typeof COLOURS)[number];

/* The drawings are in a square of 40 units. */
const SHAPES_DRAWN = {
	circle: "M20 2a18 18 0 1 1 0 36a18 18 0 1 1 0-36z",
	square: "M13.5 2.5h13a11 11 0 0 1 11 11v13a11 11 0 0 1-11 11h-13a11 11 0 0 1-11-11v-13a11 11 0 0 1 11-11z",
	leaf: "M20 2a18 18 0 0 1 18 18v13a5 5 0 0 1-5 5H20a18 18 0 0 1 0-36z",
	arch: "M20 2.5a16 16 0 0 1 16 16V33a4.5 4.5 0 0 1-4.5 4.5h-23A4.5 4.5 0 0 1 4 33V18.5a16 16 0 0 1 16-16z",
	diamond: "M20 7.5L32.5 20 20 32.5 7.5 20z",
	flower:
		"M11.5 2.5a8.7 8.7 0 0 1 8.5 3a8.7 8.7 0 0 1 14.5 14.5a8.7 8.7 0 0 1-14.5 14.5A8.7 8.7 0 0 1 5.5 20a8.7 8.7 0 0 1 6-17.5z",
	hexagon: "M20 5.5l12.5 7.25v14.5L20 34.5 7.5 27.25v-14.5z",
};
export type Shape = keyof typeof SHAPES_DRAWN;
export const SHAPES = Object.keys(SHAPES_DRAWN) as Shape[];
/** The shapes with sharp corners are rounded by a line of their own colour. */
const ROUNDING: Partial<Record<Shape, number>> = { diamond: 9, hexagon: 7 };

/**
 * Where the white and the pupil of each eye are, and the lines that stand for a happy, a shut and a heavy eye. `gaze`
 * takes a pupil to the rim of its white: at small size, less would not be seen.
 */
const EYES_DRAWN = {
	one: {
		white: "M20 10.5a9.5 9.5 0 1 1 0 19a9.5 9.5 0 1 1 0-19z",
		pupils: [[20, 20]],
		radius: 4.8,
		gaze: 4.5,
		happy: "M13 22.5q7-8.5 14 0",
		shut: "M13 21q7 4 14 0",
		lid: "M9.5 9.5h21v9.5h-21z",
	},
	two: {
		white: "M13.5 13a6 6 0 1 1 0 12a6 6 0 1 1 0-12zM26.5 13a6 6 0 1 1 0 12a6 6 0 1 1 0-12z",
		pupils: [
			[13.5, 19],
			[26.5, 19],
		],
		radius: 3,
		gaze: 2.8,
		happy: "M9 21q4-6 8 0M23 21q4-6 8 0",
		shut: "M9 19.5q4 3 8 0M23 19.5q4 3 8 0",
		lid: "M7 12h26v6.5H7z",
	},
	visor: {
		white: "M13.5 13.5h13a6 6 0 0 1 0 12h-13a6 6 0 0 1 0-12z",
		pupils: [[20, 19.5]],
		radius: 3.8,
		gaze: 8,
		happy: "M12 21.5q8-7 16 0",
		shut: "M12 20h16",
		lid: "M6.5 12h27v7h-27z",
	},
};
export type Eyes = keyof typeof EYES_DRAWN;
export const EYES = Object.keys(EYES_DRAWN) as Eyes[];

/** What a person chose for an agent: eyes, an abstract mark like a letter, or a picture of their own. */
export type Look = { colour: AgentColour; shape: Shape } & ({ eyes: Eyes } | { mark: string } | { picture: string });

export type FaceState = "ready" | "working" | "waiting" | "done" | "stopped" | "asleep";

export const stateWords = words<Record<FaceState, string>>({
	it: {
		ready: "Pronto",
		working: "Al lavoro",
		waiting: "In attesa di te",
		done: "Completato",
		stopped: "Interrotto",
		asleep: "Inattivo",
	},
	en: {
		ready: "Ready",
		working: "Working",
		waiting: "Waiting for you",
		done: "Done",
		stopped: "Stopped",
		asleep: "Asleep",
	},
});

/** A mark and a picture have no eye to say the state with, so a small sign beside them does. */
const SIGNS: Partial<Record<FaceState, string>> = {
	working: "M28.5 32h.1M32 32h.1M35.5 32h.1",
	done: "M28.5 32.5l2.5 2.5 4.5-5",
	stopped: "M30 29v6M34 29v6",
	asleep: "M28 31q4 4 8 0",
};

/**
 * The face of an agent. It moves when its state changes, and nods from time to time while it waits for the person:
 * otherwise it is still. Every state can be told apart without any motion.
 */
export function Face({
	look: chosen,
	state = "ready",
	size = "medium",
	name,
}: {
	look: Look;
	state?: FaceState;
	size?: "small" | "medium" | "large" | "hero";
	/** Said with the state. Without it the face is not read, because the text beside it says both. */
	name?: string;
}) {
	const say = useWords(stateWords);
	const clip = useId();
	const [first] = useState(state);
	const [changed, setChanged] = useState(false);
	if (!changed && state !== first) setChanged(true);

	const eyes = "eyes" in chosen ? EYES_DRAWN[chosen.eyes] : undefined;
	const line = ROUNDING[chosen.shape] ?? 1;
	const open = state !== "done" && state !== "asleep";
	const sign = eyes ? undefined : SIGNS[state];
	return (
		<svg
			className={look.face}
			viewBox="0 0 40 40"
			data-colour={chosen.colour}
			data-state={state}
			data-eyes={"eyes" in chosen ? chosen.eyes : undefined}
			data-size={size}
			data-moved={changed || undefined}
			role="img"
			aria-label={name ? `${name}, ${say[state]}` : undefined}
			aria-hidden={name ? undefined : true}
		>
			{/* A new element for each state, so that the movement of a change plays again. */}
			<g key={state} className={look.body}>
				{"picture" in chosen ? (
					<>
						<clipPath id={clip}>
							<path d={SHAPES_DRAWN[chosen.shape]} />
						</clipPath>
						<image
							className={look.picture}
							href={chosen.picture}
							width="40"
							height="40"
							preserveAspectRatio="xMidYMid slice"
							clipPath={`url(#${clip})`}
						/>
					</>
				) : (
					<path className={look.shape} d={SHAPES_DRAWN[chosen.shape]} strokeWidth={line} />
				)}
				{"mark" in chosen && (
					<text className={look.mark} x="20" y="27" fontSize="19">
						{chosen.mark}
					</text>
				)}
				{eyes && open && (
					<>
						<path className={look.white} d={eyes.white} />
						{eyes.pupils.map(([x = 0, y = 0]) => (
							// Each pupil turns around the middle of its own eye.
							<g key={x} className={look.orbit} style={{ transformOrigin: `${x * 2.5}% ${y * 2.5}%` }}>
								<circle className={look.pupil} cx={state === "working" ? x + eyes.gaze : x} cy={y} r={eyes.radius} />
							</g>
						))}
					</>
				)}
				{eyes && state === "stopped" && <path className={look.lid} d={eyes.lid} />}
				{eyes && state === "done" && <path className={look.line} d={eyes.happy} />}
				{eyes && state === "asleep" && <path className={look.line} d={eyes.shut} />}
			</g>
			{sign && (
				<>
					<circle className={look.badge} cx="32" cy="32" r="8" />
					<path className={look.sign} d={sign} />
				</>
			)}
			{state === "waiting" && <circle className={look.badge} cx="34" cy="6" r="6" />}
		</svg>
	);
}

/** A person: their picture, or the first letter of their name. */
export function Avatar({
	name,
	picture,
	size = "medium",
}: {
	name: string;
	picture?: string | undefined;
	size?: "small" | "medium";
}) {
	return (
		<span className={look.avatar} data-size={size} role="img" aria-label={name}>
			{picture ? <img src={picture} alt="" /> : name.charAt(0).toUpperCase()}
		</span>
	);
}
