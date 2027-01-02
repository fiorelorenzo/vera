import { afterEach, expect, test, vi } from "vitest";
import { followVisibility, type Message, type Work, watchConversation, watchWork } from "./index";

const core = vi.hoisted(() => ({
	invoke: vi.fn(),
	channels: [] as { onmessage: (value: unknown) => void }[],
}));
vi.mock("@tauri-apps/api/core", () => ({
	invoke: core.invoke,
	Channel: class {
		onmessage = () => {};
		constructor() {
			core.channels.push(this);
		}
	},
}));
afterEach(() => {
	core.invoke.mockReset();
	core.channels.length = 0;
});

const message = (id: string, text: string): Message => ({
	id,
	files: [],
	sending: null,
	author: { kind: "person", id: "luca" },
	at: 0,
	text,
	state: "writing",
});

test("changes make the conversation, and what did not change stays the same object", () => {
	core.invoke.mockResolvedValue(7);
	const seen: (readonly Message[])[] = [];
	watchConversation("talk", (messages) => seen.push(messages), vi.fn());
	const tell = (value: unknown) => core.channels[0]?.onmessage(value);
	tell([{ change: "from", from: 0, messages: [message("1", "Ciao"), message("2", "Ec")] }]);
	tell([{ change: "grew", message: "2", text: "comi" }]);
	tell([{ change: "from", from: 1, messages: [message("3", "Altro")] }]);
	expect(seen.map((messages) => messages.map((m) => m.text))).toEqual([
		["Ciao", "Ec"],
		["Ciao", "Eccomi"],
		["Ciao", "Altro"],
	]);
	expect(seen[1]?.[0]).toBe(seen[0]?.[0]);
	expect(seen[1]?.[1]).not.toBe(seen[0]?.[1]);
});

test("what a long conversation did arrives from its end, and what is earlier goes before it", () => {
	core.invoke.mockResolvedValue(7);
	const seen: (readonly Work[])[] = [];
	watchWork("talk", (work) => seen.push(work), vi.fn());
	const tell = (value: unknown) => core.channels[0]?.onmessage(value);
	const stop = (n: number): Work => ({ n, at: n, after: null, did: "stop", by: "luca" });
	tell([{ change: "from", from: 0, work: [stop(3), stop(4)] }]);
	tell([{ change: "earlier", work: [stop(1), stop(2)] }]);
	tell([{ change: "set", at: 3, work: stop(5) }]);
	expect(seen.map((work) => work.map((one) => one.n))).toEqual([
		[3, 4],
		[1, 2, 3, 4],
		[1, 2, 3, 5],
	]);
	expect(seen[1]?.[2]).toBe(seen[0]?.[0]);
});

test("the core hears when the window is hidden and when it is seen again", () => {
	const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
	const stop = followVisibility();
	visibility.mockReturnValue("hidden");
	document.dispatchEvent(new Event("visibilitychange"));
	stop();
	visibility.mockReturnValue("visible");
	document.dispatchEvent(new Event("visibilitychange"));
	expect(core.invoke.mock.calls).toEqual([
		["in_view", { inView: true }],
		["in_view", { inView: false }],
	]);
	visibility.mockRestore();
});

test("stopping ends the watch in the core, even when stopped before the core answered", async () => {
	let answer = (_id: number) => {};
	core.invoke.mockReturnValueOnce(
		new Promise<number>((resolve) => {
			answer = resolve;
		}),
	);
	const listener = vi.fn();
	const stop = watchConversation("talk", listener, vi.fn());
	stop();
	answer(7);
	await vi.waitFor(() => expect(core.invoke).toHaveBeenLastCalledWith("unwatch", { id: 7 }));
	core.channels[0]?.onmessage([{ change: "from", from: 0, messages: [] }]);
	expect(listener).not.toHaveBeenCalled();
});
