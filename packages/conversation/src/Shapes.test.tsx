/* Every shape of request the runner can send, from its own list: who has read it all can say yes, who has not cannot,
   and what can never be allowed never is. */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { Ask } from "@vera/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type Live, LiveContext } from "./context";
import { Request } from "./Request";
import shapes from "./shapes.json";

/* The page measures nothing here: what is to be read is said to be far below, or on the screen, by the test. */
let below = true;
const rect = (top: number, height: number) => ({ top, bottom: top + height, height, width: 300, left: 0, right: 300 });
beforeEach(() => {
	below = true;
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		return (this.hasAttribute("data-read") ? rect(below ? 5000 : 10, 200) : rect(0, innerHeight)) as DOMRect;
	});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 40)));

test.each(shapes)("$name", async (shape) => {
	const decide = vi.fn(async () => {});
	const answer = vi.fn(async () => {});
	const live: Live = {
		actions: {
			decide,
			answer,
			answerOffer: async () => {},
			workIn: async () => {},
			leave: async () => {},
			openStep: async () => ({ input: shape.whole, output: null }),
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
	const ask = shape.ask as Ask;
	const view = render(
		<LiveContext value={live}>
			<Request request={shape.name} ask={ask} closed={null} tool={shape.tool} />
		</LiveContext>,
	);
	await settle();
	const yes = () => [...view.container.querySelectorAll("button")].at(-1) as HTMLButtonElement;
	if (ask.kind === "question") {
		const unadvised = ask.questions.some((query) => query.recommended === null || !query.options.length);
		fireEvent.click(yes());
		expect(answer).toHaveBeenCalledTimes(unadvised ? 0 : 1);
		if (!unadvised) return;
		ask.questions.forEach((query, at) => {
			const field = view.container.querySelector(`input[name="other-${at}"]`) as HTMLInputElement;
			if (query.options.length) {
				const block = field.closest("div[data-query]") as HTMLElement;
				fireEvent.click(block.querySelector('input[type="radio"], input[type="checkbox"]') as HTMLInputElement);
			} else fireEvent.change(field, { target: { value: "Il 5 marzo" } });
		});
		fireEvent.click(yes());
		expect(answer).toHaveBeenCalledTimes(1);
		return;
	}
	// Words a tool wrote where none are expected are on the card as well.
	if (shape.name.includes("words after a header")) {
		expect(view.container.textContent).toContain("ANCHE_QUESTO");
		expect(view.container.textContent).toContain("E_QUESTO");
	}
	// Every text of a call that starts helpers is on the card before anything else is opened.
	if (shape.tool === "task" && ask.kind === "permission") {
		const texts = (value: unknown): string[] =>
			typeof value === "string"
				? [value]
				: value && typeof value === "object"
					? Object.values(value).flatMap(texts)
					: [];
		for (const one of texts(JSON.parse(ask.input))) expect(view.container.textContent).toContain(one);
	}
	// Not read: no yes.
	fireEvent.click(yes());
	expect(decide).not.toHaveBeenCalled();
	const read = async () => {
		below = false;
		act(() => void document.dispatchEvent(new Event("scroll")));
		await settle();
	};
	await read();
	if (shape.whole) {
		fireEvent.click(yes());
		expect(decide).not.toHaveBeenCalled();
		const show = [...view.container.querySelectorAll("button")].find((b) => b.textContent === "Show all");
		below = true;
		fireEvent.click(show as HTMLButtonElement);
		await settle();
		fireEvent.click(yes());
		expect(decide).not.toHaveBeenCalled();
		await read();
	}
	fireEvent.click(yes());
	if (shape.can === "never") expect(decide).not.toHaveBeenCalled();
	else expect(decide).toHaveBeenCalledWith(shape.name, "allow");
});
