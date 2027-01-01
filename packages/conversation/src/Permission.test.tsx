/* Thousands of random orders of what happens to a permission on the screen: a yes never leaves for a call whose whole
   was not there. */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { Ask } from "@vera/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type Live, LiveContext } from "./context";
import { held, indented, sha256 } from "./gate";
import { Request } from "./Request";

/** The observers that are watching, so that a test decides when the end of a call comes on the screen. */
let watching = new Set<() => void>();
beforeEach(() => {
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			private readonly seen: () => void;
			constructor(on: (entries: { isIntersecting: boolean }[]) => void) {
				this.seen = () => on([{ isIntersecting: true }]);
			}
			observe() {
				watching.add(this.seen);
			}
			disconnect() {
				watching.delete(this.seen);
			}
		},
	);
});
afterEach(() => {
	cleanup();
	watching = new Set();
	vi.unstubAllGlobals();
});

const random = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

/* Every value of the whole call is there. */
const whole = (on: string | null | undefined) =>
	!!on?.includes("rm -rf build && publish") && on.includes("the end that was cut");
const WHOLE = '{"command":"rm -rf build && publish","note":"the end that was cut"}';
const PART = '{"command":"rm -rf build';

test("no order of events lets a yes leave for a call whose whole was not on screen", async () => {
	const digest = await sha256(WHOLE);
	let yeses = 0;
	for (let seed = 1; seed <= 150; seed++) {
		const chance = random(seed);
		const cut = [null, null, digest, digest, ""][Math.floor(chance() * 5)] as string | null;
		const input = cut === null ? WHOLE : PART;
		const ask = (): Ask => ({
			kind: "permission",
			step: "s1",
			call: "bash",
			input,
			for_session: true,
			reaches: [],
			cut,
		});
		let current = ask();
		/* What the person was shown to the end, as it was on the screen. */
		let shownToTheEnd: string | undefined;
		const done: string[] = [];
		const wrong: string[] = [];
		let opening: ((detail: { input: string | null; output: null } | null) => void) | undefined;
		const live: Live = {
			actions: {
				decide: async (_, decision) => {
					if (decision === "deny") return;
					yeses++;
					const on = document.querySelector("[data-call]")?.textContent;
					if (cut === "" || !whole(on) || !whole(shownToTheEnd))
						wrong.push(`seed ${seed} ${decision} on ${on}\n${done.join("\n")}`);
				},
				answer: async () => {},
				leave: async () => {},
				openStep: () => new Promise((resolve) => (opening = resolve)),
				stopRunning: async () => {},
			},
			agent: "Elia",
			look: { colour: "coral", shape: "leaf", eyes: "two" },
			offline: false,
			computer: "Portatile",
			sending: new Set(),
			refused: new Set(),
			helpers: [],
			tasks: new Map(),
			behind: [],
			stopping: new Set(),
		};
		const card = () => (
			<LiveContext value={{ ...live }}>
				<Request request="r1" ask={current} closed={null} tool="bash" />
			</LiveContext>
		);
		const view = render(card());
		const press = (name: string) => {
			const button = [...view.container.querySelectorAll("button")].find((b) => b.textContent === name);
			if (button) fireEvent.click(button);
		};
		const things = [
			() => press("Run the command"),
			() => press("Allow commands for the whole session"),
			() => press("Show all"),
			() => {
				const answers = [
					{ input: WHOLE, output: null },
					{ input: `${WHOLE} `, output: null },
					{ input: PART, output: null },
					{ input: null, output: null },
					null,
				];
				opening?.(answers[Math.floor(chance() * answers.length)] as never);
				opening = undefined;
			},
			() => {
				for (const seen of watching) {
					shownToTheEnd = view.container.querySelector("[data-call]")?.textContent ?? undefined;
					act(seen);
				}
			},
			() => {
				current = ask();
				view.rerender(card());
			},
		];
		for (let i = 0; i < 16; i++) {
			const at = Math.floor(chance() * things.length);
			done.push(`${at}`);
			things[at]?.();
			await settle();
		}
		expect(wrong).toEqual([]);
		cleanup();
	}
	// The orders do reach a yes, or the property says nothing.
	expect(yeses).toBeGreaterThan(20);
}, 60_000);

test("a yes waits for the whole and for its end, and is never given where nothing holds the whole", () => {
	expect(held("{}", null, undefined, undefined)).toBe("unseen");
	expect(held("{}", null, undefined, "{}")).toBeUndefined();
	expect(held("{", "abc", undefined, "{")).toBe("cut");
	expect(held("{", "abc", "{}", "{")).toBe("unseen");
	expect(held("{", "abc", "{}", "{}")).toBeUndefined();
	expect(held("{}", "", "{}", "{}")).toBe("never");
});

test("the call is laid out without changing anything inside its texts", () => {
	const call = '{"a":"x\\u202e{,}\\"","b":[1,{}]}';
	expect(indented(call).replace(/\n\s*/g, "").replace(/": /g, '":')).toBe(call);
});
