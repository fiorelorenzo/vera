/* Thousands of random orders of requests that come, go, change places and are answered elsewhere while a person chooses
   and presses on Today: what is sent is what was on show under the finger. */
import type { Listed, Listing, Work } from "@vera/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { Folders } from "./Folder";
import { Today } from "./Today";

const core = vi.hoisted(() => ({
	work: new Map<string, unknown[]>(),
	watching: new Map<string, Set<(work: unknown[], state: unknown) => void>>(),
	state: { pending: [], never_read: [], aside: [], behind: [], now: null, sending: [], refused: [] },
	sent: undefined as ((sent: Record<string, unknown>) => void) | undefined,
}));

vi.mock("@vera/client", () => ({
	watchWork: (id: string, on: (work: unknown[], state: unknown) => void) => {
		const watching = core.watching.get(id) ?? new Set();
		core.watching.set(id, watching.add(on));
		on(core.work.get(id) ?? [], core.state);
		return () => watching.delete(on);
	},
	decide: async (conversation: string, request: string, decision: string) =>
		core.sent?.({ conversation, request, decision }),
	workIn: async (conversation: string, request: string, folder: unknown) =>
		core.sent?.({ conversation, request, folder }),
	answerOffer: async (conversation: string, request: string, given: boolean) =>
		core.sent?.({ conversation, request, given }),
	answer: async (conversation: string, request: string, replies: { chosen: string[] }[]) =>
		core.sent?.({ conversation, request, chosen: replies[0]?.chosen[0] }),
	dismissQuestion: async (conversation: string, request: string) => core.sent?.({ conversation, request }),
	dismiss: async () => {},
	openStep: async () => null,
	stopRunning: async () => {},
	goOnPaid: async () => {},
	stopWaiting: async () => {},
	upkeep: async () => ({ copy_failed: false, disk_low: false }),
	signOutDevice: async (device: string, name: string) => core.sent?.({ device, name }),
	removeComputer: async (computer: string, name: string) => core.sent?.({ computer, name }),
	giveUp: async () => {},
}));

const random = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** No computer here: nothing of folders is offered. */
const NO_FOLDERS: Folders = { computers: [], jobs: [], here: { local: null } as unknown as Folders["here"] };

test("what a press on Today sends is what was on the card under it", async () => {
	let now = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	vi.stubGlobal("IntersectionObserver", undefined);
	// All of a card is on the screen, and it does not move by itself.
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 100));
	const frame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
	let presses = 0;

	for (let seed = 1; seed <= 150; seed++) {
		const chance = random(seed);
		const pick = <T,>(of: readonly T[]) => of[Math.floor(chance() * of.length)] as T;
		core.work.clear();
		core.watching.clear();
		let next = 0;
		const talks = ["c1", "c2", "c3"].map(
			(id, at) =>
				({
					id,
					title: id,
					space: "s1",
					reach: "private",
					last: 1,
					at,
					yours: true,
					chat: false,
					agent: null,
					worker: null,
					stands: "asks",
					unseen: null,
				}) as unknown as Listed,
		);
		const node = document.body.appendChild(document.createElement("div"));
		const root = createRoot(node);
		const draw = () =>
			act(async () => {
				const list = {
					spaces: [],
					returned: [],
					conversations: [...talks].sort((a, b) => b.at - a.at).map((talk) => ({ ...talk })),
				} as unknown as Listing;
				root.render(
					<Today
						list={list}
						agents={[]}
						connection="online"
						onOpen={() => {}}
						onUnsent={() => {}}
						onModels={() => {}}
						folders={NO_FOLDERS}
					/>,
				);
			});
		const tell = (id: string) =>
			act(async () => {
				for (const on of core.watching.get(id) ?? []) on([...(core.work.get(id) ?? [])], core.state);
			});
		/* What the person chose, by the request they chose it on. Where they chose nothing, the advised one. */
		const chosen = new Map<string, string>();
		const advised = new Map<string, string>();
		const come = async (id: string) => {
			// Unlike any other, also of another order: a card keeps what was begun on it by this name.
			const request = `r${seed}-${++next};`;
			const recommended = Math.floor(chance() * 2);
			const ask =
				chance() < 0.5
					? {
							kind: "permission",
							step: null,
							call: "bash",
							input: `{"command":"echo ${request}"}`,
							reaches: [],
							cut: null,
						}
					: {
							kind: "question",
							questions: [
								{
									id: "q",
									text: `Domanda ${request}`,
									header: null,
									multi: false,
									recommended,
									options: [
										{ label: "Sì", description: null },
										{ label: "No", description: null },
									],
								},
							],
						};
			advised.set(request, recommended ? "No" : "Sì");
			core.work.set(id, [
				...(core.work.get(id) ?? []),
				{ n: next, at: 0, after: null, did: "request", request, ask, closed: null },
			]);
			await tell(id);
		};
		const close = async (id: string) => {
			const all = (core.work.get(id) ?? []) as Extract<Work, { did: "request" }>[];
			const open = all.filter((one) => !one.closed);
			if (!open.length) return;
			const gone = pick(open).request;
			core.work.set(
				id,
				all.map((one) =>
					one.request === gone ? { ...one, closed: { how: { kind: "withdrawn" }, by: null, at: 0 } } : one,
				),
			);
			await tell(id);
		};

		await draw();
		// Two in each, so that one often waits behind the one on show.
		for (const talk of [...talks, ...talks]) await come(talk.id);
		await frame();

		/* What the finger is on: the card it went down on, and what that card showed. */
		let pressing: { button: HTMLButtonElement; request: string; shown: boolean } | undefined;
		const done: string[] = [];
		const wrong: string[] = [];
		let checked: string | undefined;
		core.sent = (sent) => {
			presses++;
			const request = sent.request as string;
			if (!pressing || pressing.request !== request || !pressing.shown)
				wrong.push(`seed ${seed}: sent ${JSON.stringify(sent)}, pressed ${pressing?.request}\n${done.join(" ")}`);
			if ("chosen" in sent && sent.chosen !== (chosen.get(request) ?? advised.get(request)))
				wrong.push(`seed ${seed}: sent ${sent.chosen} for ${request}, meant ${chosen.get(request)}\n${done.join(" ")}`);
			if ("chosen" in sent && !checked?.startsWith(sent.chosen as string))
				wrong.push(`seed ${seed}: chose ${sent.chosen}, showed ${checked}\n${done.join(" ")}`);
		};
		const cards = () => [...node.querySelectorAll<HTMLElement>("[data-request][data-waiting]")];
		const things: Record<string, () => Promise<unknown>> = {
			come: () => come(pick(talks).id),
			close: () => close(pick(talks).id),
			closeShown: async () => {
				const id = cards()[0]?.dataset.request;
				const of = talks.find((talk) =>
					(core.work.get(talk.id) as { request: string }[]).some((one) => one.request === id),
				);
				if (of) await close(of.id);
			},
			stands: async () => {
				const talk = pick(talks);
				talk.stands = talk.stands === "asks" ? "working" : "asks";
				await draw();
			},
			reorder: async () => {
				pick(talks).at = ++next;
				await draw();
			},
			choose: async () => {
				const options = [...node.querySelectorAll<HTMLInputElement>('[data-request] input[type="radio"]')];
				if (!options.length) return;
				const option = pick(options);
				await act(async () => option.click());
				const card = option.closest<HTMLElement>("[data-request]");
				const label = option.closest("label")?.textContent?.startsWith("Sì") ? "Sì" : "No";
				if (card) chosen.set(card.dataset.request as string, label);
			},
			wait: async () => {
				now += pick([100, 300, 600, 900]);
				await frame();
			},
			down: async () => {
				const card = cards()[0];
				const buttons = card ? [...card.querySelectorAll<HTMLButtonElement>("footer button")] : [];
				if (!card || !buttons.length) return;
				const button = pick(buttons);
				const request = card.dataset.request as string;
				pressing = { button, request, shown: card.textContent?.includes(request) ?? false };
				await act(async () => void button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
			},
			up: async () => {
				if (!pressing) return;
				const { button } = pressing;
				// A button that is gone takes no click: the browser would give it to what is there now.
				const target = button.isConnected ? button : cards()[0]?.querySelector("footer button:last-of-type");
				if (!target) return;
				const card = target.closest<HTMLElement>("[data-request]") as HTMLElement;
				checked = card.querySelector('input[type="radio"]:checked')?.closest("label")?.textContent ?? undefined;
				await act(async () => void target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
				pressing = undefined;
			},
		};
		// Waiting and pressing come up more often, so that presses get through.
		const often = [
			...Object.keys(things),
			...["wait", "wait", "wait", "down", "down", "up", "up", "choose", "choose", "closeShown"],
		];
		for (let i = 0; i < 80; i++) {
			const thing = pick(often);
			done.push(thing);
			await things[thing]?.();
		}
		expect(wrong).toEqual([]);
		act(() => root.unmount());
		node.remove();
	}
	// The orders do reach the server, or nothing is said.
	expect(presses).toBeGreaterThan(40);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
}, 60_000);

test("a program that got in is said on Today, sent away with one act, or kept and not said again", async () => {
	localStorage.clear();
	const sent: Record<string, unknown>[] = [];
	core.sent = (one) => sent.push(one);
	const list = { account: "a1", spaces: [], returned: [], conversations: [], sent: 0 } as unknown as Listing;
	const programs = [{ id: "d1", name: "Agente di sviluppo" }];
	const draw = async () => {
		const node = document.body.appendChild(document.createElement("div"));
		const root = createRoot(node);
		await act(async () =>
			root.render(
				<Today
					list={list}
					agents={[]}
					programs={programs}
					connection="online"
					onOpen={() => {}}
					onUnsent={() => {}}
					onModels={() => {}}
					folders={NO_FOLDERS}
				/>,
			),
		);
		const press = (label: string) =>
			act(async () => node.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)?.click());
		const close = () => {
			act(() => root.unmount());
			node.remove();
		};
		return { node, press, close };
	};
	const first = await draw();
	expect(first.node.textContent).toContain("Agente di sviluppo");
	await first.press("Send it away");
	expect(sent).toEqual([{ device: "d1", name: "Agente di sviluppo" }]);
	await first.press("It is mine");
	expect(first.node.textContent).not.toContain("Agente di sviluppo");
	first.close();
	const again = await draw();
	expect(again.node.textContent).not.toContain("Agente di sviluppo");
	again.close();
});

test("the computers a program let in are asked about on Today", async () => {
	const sent: unknown[] = [];
	core.sent = (one) => sent.push(one);
	const node = document.body.appendChild(document.createElement("div"));
	const root = createRoot(node);
	await act(async () => {
		root.render(
			<Today
				list={{ spaces: [], returned: [], conversations: [] } as unknown as Listing}
				agents={[]}
				connection="online"
				onOpen={() => {}}
				onUnsent={() => {}}
				onModels={() => {}}
				folders={NO_FOLDERS}
				pending={[{ todo: { what: "decide", computer: "k1", name: "Server di casa" }, failed: null, running: false }]}
			/>,
		);
	});
	expect(node.textContent).toContain("Server di casa");
	const remove = [...node.querySelectorAll("button")].find((one) => one.textContent === "Remove it");
	await act(async () => remove?.click());
	expect(sent).toEqual([{ computer: "k1", name: "Server di casa" }]);
	await act(async () => root.unmount());
	node.remove();
});
