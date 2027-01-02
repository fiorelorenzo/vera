/* The name and the look a new agent comes with: nobody starts from an empty field. */
import type { Agent, Colour, Look } from "@vera/client";
import { CHARACTERS, COLOURS } from "@vera/ui";

/**
 * Names the product's examples use, short and as easy in Italian as in English. The first agent is Vera, who greeted
 * the person at the door, and its look is hers.
 */
const FIRST = "Vera";
const NAMES = ["Ada", "Leo", "Nina", "Teo", "Iris", "Elia", "Lina", "Bruno", "Nora", "Mia"];

/** The colours as they sit around the wheel: two far apart here are told apart at a glance. */
const WHEEL: readonly Colour[] = ["coral", "sand", "yellow", "olive", "green", "cyan", "blue", "pink"];

const apart = (a: Colour, b: Colour) => {
	const steps = Math.abs(WHEEL.indexOf(a) - WHEEL.indexOf(b));
	return Math.min(steps, WHEEL.length - steps);
};

/** The one whose turn it is among those nobody has, or among all once each is taken. */
const pick = <T>(all: readonly T[], taken: (one: T) => boolean, turn: number): T => {
	const free = all.filter((one) => !taken(one));
	const from = free.length ? free : all;
	return from[turn % from.length] as T;
};

/** A name and a look for one more agent beside `agents`. Each further `turn` is another pair. */
export function suggest(agents: readonly Agent[], turn: number): { name: string; look: Look } {
	// A team's agents are not this person's first.
	const names = new Set(agents.map((one) => one.name.toLowerCase()));
	const first = agents.every((one) => one.space !== null) && !names.has(FIRST.toLowerCase());
	const pool = first ? [FIRST, ...NAMES] : NAMES;
	const colours = agents.map((one) => one.look.colour);
	// Farthest from every colour in use first. With none in use the order stays, and yellow leads.
	const far = (colour: Colour) => Math.min(WHEEL.length, ...colours.map((used) => apart(colour, used)));
	const ranked = [...COLOURS].sort((a, b) => far(b) - far(a));
	const characters = new Set(agents.map((one) => ("character" in one.look ? one.look.character : undefined)));
	return {
		name: pick(pool, (name) => names.has(name.toLowerCase()), turn),
		look: {
			colour: pick(ranked, (colour) => colours.includes(colour), turn),
			character: pick(CHARACTERS, (character) => characters.has(character), turn),
		},
	};
}
