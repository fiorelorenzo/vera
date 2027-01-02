import type { Character, Colour, Look } from "@vera/client";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import look from "./Face.module.css";
import { type Detail, DRAWINGS } from "./faces/drawings";
import { attach, eyeMarkup, type FaceState, lidMarkup, type Mood, show, specs } from "./faces/eyes";
import { useWords, words } from "./language";

export type { Character, Look } from "@vera/client";
export type { FaceState, Mood } from "./faces/eyes";
export type AgentColour = Colour;

export const COLOURS: readonly Colour[] = ["yellow", "blue", "coral", "green", "pink", "cyan", "sand", "olive"];
export const CHARACTERS = Object.keys(DRAWINGS) as Character[];

export const stateWords = words<Record<FaceState, string>>({
	it: {
		ready: "Pronto",
		working: "Al lavoro",
		waiting: "In attesa di te",
		done: "Completato",
		stopped: "Fermato",
		asleep: "Inattivo",
		listening: "In ascolto",
	},
	en: {
		ready: "Ready",
		working: "Working",
		waiting: "Waiting for you",
		done: "Done",
		stopped: "Stopped",
		asleep: "Asleep",
		listening: "Listening",
	},
});

/* The small sign that says a state where the eyes are too small to, where there are none, or while nothing moves. */
const SIGNS: Partial<Record<FaceState, string>> = {
	working: "M80 88h.1M86.5 88h.1M93 88h.1",
	done: "M80 88l4.5 4.5 8.5-9",
	stopped: "M83 82v12M91 82v12",
	asleep: "M82 83h10l-10 10h10",
	listening: "M82 84v8M87 80v16M92 84v8",
};
const PLATE = "M30 6H70C86 6 94 14 94 30V70C94 86 86 94 70 94H30C14 94 6 86 6 70V30C6 14 14 6 30 6Z";

type Size = "small" | "medium" | "large" | "hero";
const DETAIL: Record<Size, Detail> = { small: 0, medium: 1, large: 1, hero: 2 };

/** The drawing of a character and the shut eyes that cover it for a blink. */
function drawn(character: Character, lod: Detail, id: string) {
	const drawing = DRAWINGS[character];
	const art = drawing.draw(id, lod);
	const eyes = specs(drawing, lod)
		.map((spec, i) => eyeMarkup(drawing, spec, lod, `${id}y${i}`))
		.join("");
	return {
		face:
			(art.defs ? `<defs>${art.defs}</defs>` : "") +
			`<g class="body">${art.back ?? ""}${art.body ?? ""}${art.front ?? ""}<g>${eyes}</g></g>`,
		lids: lod < 2 ? lidMarkup(drawing, lod, id) : "",
	};
}

/**
 * The face of an agent. A character blinks now and then, reads while it works and hops when it wants the person; a
 * mark or a picture moves only when the state changes. Every state can be told apart without any motion.
 */
export function Face({
	look: chosen,
	state = "ready",
	size = "medium",
	name,
	lively = false,
	mood,
	gaze,
}: {
	look: Look;
	state?: FaceState;
	size?: Size;
	/** Said with the state. Without it the face is not read, because the text beside it says both. */
	name?: string;
	/** The one in front of the person: it wakes, breathes, looks around, follows a near pointer. */
	lively?: boolean;
	mood?: Mood | undefined;
	/** Where a lively face is asked to look, from -1 to 1 across and down. */
	gaze?: readonly [number, number] | undefined;
}) {
	const say = useWords(stateWords);
	/* Ids that a `url(#…)` takes: React's have marks it does not. */
	const id = `f${useId().replace(/[^\w-]/g, "")}`;
	const root = useRef<HTMLSpanElement>(null);
	const [first] = useState(state);
	const [changed, setChanged] = useState(false);
	if (!changed && state !== first) setChanged(true);

	const character = "character" in chosen ? chosen.character : undefined;
	const lod = DETAIL[size];
	const art = useMemo(() => (character ? drawn(character, lod, id) : undefined), [character, lod, id]);
	const [gx, gy] = gaze ?? [];
	useLayoutEffect(() => {
		if (art && character && root.current) return attach(root.current, DRAWINGS[character], lod);
	}, [art, character, lod]);
	useLayoutEffect(() => {
		if (art && root.current)
			show(root.current, state, mood, gx === undefined || gy === undefined ? undefined : [gx, gy]);
	}, [art, state, mood, gx, gy]);

	return (
		<span
			ref={root}
			className={look.face}
			data-colour={chosen.colour}
			data-state={state}
			data-character={character}
			data-lively={lively || undefined}
			data-mood={mood}
			data-size={size}
			data-lod={lod}
			data-moved={changed || undefined}
			role="img"
			aria-label={name ? `${name}, ${say[state]}` : undefined}
			aria-hidden={name ? undefined : true}
		>
			<svg viewBox="-4 -4 108 112" aria-hidden="true">
				{art ? (
					// Drawn once as text and then moved by the engine, which React must not draw over.
					// biome-ignore lint/security/noDangerouslySetInnerHtml: our own drawings, nothing anybody wrote
					<g dangerouslySetInnerHTML={{ __html: art.face }} />
				) : (
					/* A new element for each state, so that the movement of a change plays again. */
					<g key={state} className={look.flat}>
						{"picture" in chosen ? (
							<>
								<clipPath id={id}>
									<path d={PLATE} />
								</clipPath>
								<image
									className={look.picture}
									href={chosen.picture}
									x="6"
									y="6"
									width="88"
									height="88"
									preserveAspectRatio="xMidYMid slice"
									clipPath={`url(#${id})`}
								/>
							</>
						) : (
							<>
								<path className={look.plate} d={PLATE} />
								<text className={look.letter} x="50" y="66" fontSize="46">
									{"mark" in chosen ? chosen.mark : ""}
								</text>
							</>
						)}
					</g>
				)}
				{Object.entries(SIGNS).map(([sign, d]) => (
					<g key={sign} className={look.sign} data-sign={sign}>
						<circle cx="86.5" cy="88" r="14" className={look.badge} />
						<path d={d} className={look.mark} />
					</g>
				))}
				<g className={look.sign} data-sign="waiting">
					<circle cx="89" cy="11" r="11" className={look.badge} />
				</g>
				{lod > 0 && (
					<>
						<path className={look.sound} d="M99 40q6 10 0 20M104 34q10 16 0 32" />
						<path className={look.sleep} d="M83 10h9l-9 9h9M96 0h6l-6 6h6" />
					</>
				)}
			</svg>
			{art?.lids && (
				<svg
					className={look.lids}
					data-lids
					viewBox="-4 -4 108 112"
					aria-hidden="true"
					// biome-ignore lint/security/noDangerouslySetInnerHtml: our own drawings, nothing anybody wrote
					dangerouslySetInnerHTML={{ __html: art.lids }}
				/>
			)}
		</span>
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
