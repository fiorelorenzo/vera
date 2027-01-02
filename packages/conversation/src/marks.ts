/* The words that changed inside a line, between a line taken out and the one that takes its place. */
import type { Line } from "@vera/client";

/** A piece of a line, and whether it is of what changed. */
export type Piece = { text: string; changed: boolean };

/** Past this many words a line is marked whole: comparing them costs the square of their number. */
const MOST = 400;

const words = (text: string) => text.match(/\w+|\s+|[^\w\s]/gu) ?? [];

/** The pieces of two lines by what they share. Nothing when they share too little for marks to help. */
export function compare(before: string, after: string): [Piece[], Piece[]] | undefined {
	const a = words(before);
	const b = words(after);
	if (!a.length || !b.length || a.length > MOST || b.length > MOST) return undefined;
	// The longest common sequence, by a table of its lengths from each place on.
	const length = new Uint16Array((a.length + 1) * (b.length + 1));
	const at = (i: number, j: number) => i * (b.length + 1) + j;
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			length[at(i, j)] =
				a[i] === b[j]
					? (length[at(i + 1, j + 1)] as number) + 1
					: Math.max(length[at(i + 1, j)] as number, length[at(i, j + 1)] as number);
	const old: Piece[] = [];
	const now: Piece[] = [];
	const add = (pieces: Piece[], text: string, changed: boolean) => {
		const last = pieces.at(-1);
		if (last?.changed === changed) last.text += text;
		else pieces.push({ text, changed });
	};
	let shared = 0;
	for (let i = 0, j = 0; i < a.length || j < b.length; ) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			if (a[i]?.trim()) shared += (a[i] as string).length;
			add(old, a[i++] as string, false);
			add(now, b[j++] as string, false);
		} else if (j >= b.length || (i < a.length && (length[at(i + 1, j)] as number) >= (length[at(i, j + 1)] as number)))
			add(old, a[i++] as string, true);
		else add(now, b[j++] as string, true);
	}
	return shared * 3 >= Math.min(before.trim().length, after.trim().length) ? [old, now] : undefined;
}

/** The marks of the lines of a hunk, by their place: each line taken out is paired with the one added in its place. */
export function marksOfLines(lines: readonly Line[]): Map<number, Piece[]> {
	const marks = new Map<number, Piece[]>();
	for (let from = 0; from < lines.length; ) {
		let added = from;
		while (lines[added]?.kind === "removed") added++;
		let end = added;
		while (lines[end]?.kind === "added") end++;
		for (let at = 0; from + at < added && added + at < end; at++) {
			const found = compare((lines[from + at] as Line).text, (lines[added + at] as Line).text);
			if (!found) continue;
			marks.set(from + at, found[0]);
			marks.set(added + at, found[1]);
		}
		from = Math.max(end, from + 1);
	}
	return marks;
}
