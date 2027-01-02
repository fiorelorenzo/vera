/* Thousands of random orders of what happens to a permission on the screen: a yes never leaves for a call whose whole
   was not there. */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { Ask } from "@vera/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type Live, LiveContext } from "./context";
import { held, indented, sha256 } from "./gate";
import { Request } from "./Request";

/* The page measures nothing here, so where the call is on the screen is said by the test: a long call, and how far
   the person has scrolled into it. */
const LONG = 2000;
const VIEW = 768;
let offset = 0;
const rect = (top: number, height: number) => ({ top, bottom: top + height, height, width: 300, left: 0, right: 300 });
beforeEach(() => {
	offset = 0;
	vi.stubGlobal("innerHeight", VIEW);
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		return (this.hasAttribute("data-read") ? rect(-offset, LONG) : rect(0, VIEW)) as DOMRect;
	});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const random = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const settle = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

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
			reaches: [],
			lasts: null,
			cut,
			why: null,
			same: null,
		});
		let current = ask();
		/* What the person was shown from its start to its end, as it was on the screen. */
		let shownWhole: string | undefined;
		let looked = { text: "", spans: [] as [number, number][] };
		offset = 0;
		const look = () => {
			const text = document.querySelector("[data-call]")?.textContent ?? "";
			if (text !== looked.text) looked = { text, spans: [] };
			looked.spans.push([offset, offset + VIEW]);
			let reach = 0;
			for (const [from, to] of [...looked.spans].sort((x, y) => x[0] - y[0])) {
				if (from > reach + 1) break;
				reach = Math.max(reach, to);
			}
			if (reach >= LONG - 1) shownWhole = text;
		};
		const done: string[] = [];
		const wrong: string[] = [];
		let opening: ((detail: { input: string | null; output: null } | null) => void) | undefined;
		const live: Live = {
			actions: {
				decide: async (_, decision) => {
					if (decision === "deny") return;
					yeses++;
					const on = document.querySelector("[data-call]")?.textContent;
					if (cut === "" || !whole(on) || !whole(shownWhole) || shownWhole !== on)
						wrong.push(`seed ${seed} ${decision} on ${on}\n${done.join("\n")}`);
				},
				answer: async () => {},
				answerOffer: async () => {},
				workIn: async () => {},
				leave: async () => {},
				openStep: () => new Promise((resolve) => (opening = resolve)),
				stopRunning: async () => {},
				goOnPaid: async () => {},
				stopWaiting: async () => {},
			},
			agent: "Elia",
			look: { colour: "coral", character: "owl" },
			offline: false,
			computer: "Portatile",
			folders: undefined,
			chooser: undefined,
			sending: new Set(),
			refused: new Map(),
			yours: true,
			openModels: () => {},
			openChanges: () => {},
			openLink: () => {},
			stopped: undefined,
			resumesAt: null,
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
		await settle();
		look();
		const press = (name: string) => {
			const button = [...view.container.querySelectorAll("button")].find((b) => b.textContent === name);
			if (button) fireEvent.click(button);
		};
		const things = [
			() => press("Run"),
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
			...[0, 1, 2].map(() => () => {
				offset = [0, 500, 1000, 1232, 1600][Math.floor(chance() * 5)] as number;
				act(() => void document.dispatchEvent(new Event("scroll")));
			}),
			() => {
				current = ask();
				view.rerender(card());
			},
		];
		for (let i = 0; i < 30; i++) {
			const at = Math.floor(chance() * things.length);
			done.push(`${at}`);
			things[at]?.();
			await settle();
			look();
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
