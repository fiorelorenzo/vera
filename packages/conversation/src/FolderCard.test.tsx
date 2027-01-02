/* The card of a folder an agent proposes, and the line that proposes a rule: what they say before a yes, and which
   presses count. */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { JobFolder } from "@vera/client";
import { afterEach, expect, test, vi } from "vitest";
import { type Live, LiveContext } from "./context";
import { FolderCard } from "./FolderCard";
import { OfferLine } from "./Offer";
import { Request } from "./Request";
import { STILL_MS } from "./still";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const taken: JobFolder[] = [];
const offers: boolean[] = [];
const live = (more: Partial<Live>): Live => ({
	actions: {
		decide: async () => {},
		answer: async () => {},
		answerOffer: async (_, given) => void offers.push(given),
		workIn: async (_, folder) => void taken.push(folder),
		leave: async () => {},
		openStep: async () => null,
		stopRunning: async () => {},
		goOnPaid: async () => {},
		stopWaiting: async () => {},
	},
	agent: "Elia",
	look: { colour: "coral", character: "owl" },
	offline: false,
	computer: "Portatile",
	folders: { computer: "c1", shared: [] },
	chooser: undefined,
	sending: new Set(),
	refused: new Map(),
	yours: true,
	openModels: () => {},
	stopped: undefined,
	resumesAt: null,
	helpers: [],
	tasks: new Map(),
	behind: [],
	stopping: new Set(),
	...more,
});
const card = (value: Live) => (
	<LiveContext value={value}>
		<FolderCard request="r1" ask={{ kind: "folder", name: "Foto", path: null, copy: false }} />
	</LiveContext>
);
const button = (node: Element, name: string) =>
	[...node.querySelectorAll("button")].find((one) => one.textContent === name);

test("a folder not shared is chosen there on its own computer, and elsewhere says how to share it", async () => {
	const picked = { computer: "c1", path: "/Users/luca/Foto cantiere" };
	const here = render(card(live({ chooser: { pick: (take) => take(picked), busy: false } })));
	expect(here.container.textContent).not.toContain("vera-runner");
	expect(here.container.textContent).not.toContain("open Vera on");
	await act(async () => void fireEvent.click(button(here.container, "Choose folder") as HTMLElement));
	expect(taken).toEqual([picked]);
	here.unmount();

	const away = render(card(live({})));
	expect(button(away.container, "Choose folder")).toBeUndefined();
	expect(button(away.container, "Work there")).toBeUndefined();
	expect(away.container.textContent).toContain("open Vera on Portatile");
	expect(away.container.querySelector("details code")?.textContent).toContain("vera-runner folders share");
});

test("a folder shared after the card says how the work is written before its yes", () => {
	const shared = [{ path: "/Users/luca/Foto", copy: true }];
	const view = render(card(live({ folders: { computer: "c1", shared } })));
	expect(view.container.textContent).toContain("your files stay as they are");
	expect(button(view.container, "Work there")).toBeDefined();
});

test("a press on the rule as it appears does nothing, and says so", async () => {
	let now = 1000;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	const view = render(
		<LiveContext value={live({})}>
			<OfferLine
				work={{
					did: "offer",
					n: 1,
					at: 0,
					after: null,
					request: "r1",
					act: { act: "command", line: "pnpm test" },
					folder: "/Users/luca/studio",
					until: 0,
					given: null,
				}}
			/>
		</LiveContext>,
	);
	const yes = button(view.container, "Let it pass") as HTMLElement;
	const press = () =>
		act(async () => {
			fireEvent.pointerDown(yes);
			fireEvent.click(yes, { detail: 1 });
		});
	await press();
	expect(offers).toEqual([]);
	expect(view.container.textContent).toContain("press again");
	now += STILL_MS;
	await press();
	expect(offers).toEqual([true]);
});

test("the closed card names the folder that was taken, which may not be the one proposed", () => {
	const view = render(
		<LiveContext value={live({})}>
			<Request
				request="r1"
				ask={{ kind: "folder", name: "Foto", path: null, copy: false }}
				closed={{ how: { kind: "chosen", folder: "Foto cantiere" }, by: null, at: 0 }}
				tool={undefined}
			/>
		</LiveContext>,
	);
	expect(view.container.querySelector("summary")?.textContent).toContain("Working in Foto cantiere");
});
