/* Every kind of thing the protocol can say is drawn: when it gains one, this fails until somebody draws it. The kinds
   are read from the types the core generates, and each needs a sample here, which `tsc` also asks for. */
import { cleanup, render } from "@testing-library/react";
import type { Ask, Closed, Missing, Notice, Work } from "@vera/client";
import { afterEach, expect, test } from "vitest";
import asks from "../../client/src/generated/Ask.ts?raw";
import type { Event } from "../../client/src/generated/Event";
import event from "../../client/src/generated/Event.ts?raw";
import type { How } from "../../client/src/generated/How";
import hows from "../../client/src/generated/How.ts?raw";
import missings from "../../client/src/generated/Missing.ts?raw";
import notices from "../../client/src/generated/Notice.ts?raw";
import done from "../../client/src/generated/Work.ts?raw";
import { type Live, LiveContext } from "./context";
import { Unprotected } from "./Standing";
import { Segment } from "./Work";

afterEach(cleanup);

const GENERATED = { Event: event, Work: done, Notice: notices, Ask: asks, How: hows, Missing: missings };
const kinds = (name: keyof typeof GENERATED, tag: string) =>
	[...new Set([...GENERATED[name].matchAll(new RegExp(`"${tag}": "(\\w+)"`, "g"))].map((found) => found[1]))].sort();

const live: Live = {
	actions: {
		decide: async () => {},
		answer: async () => {},
		answerOffer: async () => {},
		workIn: async () => {},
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

const drawn = (work: object) => {
	const view = render(
		<LiveContext value={live}>
			<Segment items={[{ n: 1, at: 0, after: null, ...work } as Work]} />
		</LiveContext>,
	);
	const text = view.container.textContent ?? "";
	cleanup();
	return text;
};

const NEWER = /this version of Vera cannot show|Update the app/;
const usage = { input: 1, output: 1, cache_read: 0, cache_write: 0, helpers: 0, cost_micros: 1, premium_hundredths: 0 };
const permission: Ask = {
	kind: "permission",
	step: null,
	call: "bash",
	input: "{}",
	reaches: [],
	lasts: null,
	cut: null,
	why: null,
	same: null,
};

const NOTICES: { [K in Notice["notice"]]: Extract<Notice, { notice: K }> } = {
	gave_up: { notice: "gave_up", tries: 3 },
	not_resumed: { notice: "not_resumed", why: "why-1" },
	not_delivered: { notice: "not_delivered", tries: 3, why: "why-2" },
	failed: { notice: "failed", why: "why-3" },
	skipped: { notice: "skipped" },
	retrying: { notice: "retrying", why: "why-4" },
	fell_back: {
		notice: "fell_back",
		from: "model-4",
		to: "model-5",
		why: { is: "limited", back_at: null },
		paid: false,
	},
	back: { notice: "back", to: "model-6" },
	said: { notice: "said", error: true, text: "text-6" },
	too_large: { notice: "too_large" },
	committed: { notice: "committed", branch: "branch-7", commit: "abc1234" },
	unchecked: { notice: "unchecked", places: [{ path: "path-8", why: { why: "failed", error: "why-9" } }] },
	not_shared: { notice: "not_shared", folder: "/folder-10" },
	tools_missing: { notice: "tools_missing", tools: ["tool-10"] },
	job_stopped: { notice: "job_stopped", tool: "tool-11", wrote: "path-12" },
	connected: { notice: "connected", to: [{ host: "path-14", port: 443, sent: 10, received: 2000 }] },
	too_many_asks: { notice: "too_many_asks", to: "path-15:80", again: false },
	too_many_places: { notice: "too_many_places", to: "path-16:80" },
	more_runs_later: { notice: "more_runs_later", more: 17 },
	no_account: { notice: "no_account" },
	disk_full: { notice: "disk_full" },
	ask_plan: { notice: "ask_plan", space: "s" },
	account: {
		notice: "account",
		provider: "provider-13",
		name: "provider-13",
		account: null,
		by_use: false,
		fault: { is: "ended" },
		paid_off: false,
	},
	paid_now: { notice: "paid_now", to: "model-14" },
	still_limited: { notice: "still_limited", tries: 13 },
	merged: { notice: "merged", branch: "branch-15", into: "branch-16" },
	not_merged: { notice: "not_merged", why: { why: "conflict" } },
	published: { notice: "published", branch: "branch-17", url: null },
	unknown: { notice: "unknown" },
};

const DID: { [K in Work["did"]]: object } = {
	step: { did: "step", step: "s", tool: "bash", intent: null, input: "{}", more: false, result: null },
	helper: { did: "helper", helper: "h", kind: "task", about: null, state: "working" },
	request: { did: "request", request: "r", ask: permission, closed: null },
	stop: { did: "stop", by: "a" },
	offer: {
		did: "offer",
		request: "r",
		act: { act: "command", line: "pnpm test" },
		folder: "/folder",
		until: 0,
		given: null,
	},
	judged: {
		did: "judged",
		tool: "bash",
		input: "ls",
		asked: false,
		grounds: { by: "harmless" },
		ms: 1,
		model: null,
		cost_micros: 0,
	},
	mode: { did: "mode", mode: "yolo", by: "a" },
	turn: { did: "turn", ending: "failed", error: "why", model: null, usage, paid: "account" },
	notice: { did: "notice", notice: NOTICES.skipped },
	runs_later: { did: "runs_later", files: [{ path: "package.json", at: 0, aside: null }] },
	changed: { did: "changed", files: 2, added: 3, removed: 1 },
	gave: { did: "gave", files: [{ id: "f", name: "file-18.pdf", bytes: 1, media: "pdf" }] },
	unknown: { did: "unknown" },
};

const ASKS: { [K in Ask["kind"]]: Extract<Ask, { kind: K }> } = {
	permission: permission as Extract<Ask, { kind: "permission" }>,
	question: {
		kind: "question",
		questions: [{ id: "q", text: "which?", header: null, options: [], multi: false, recommended: null }],
	},
	folder: { kind: "folder", name: "sito", path: "/folder/sito", copy: true },
	unknown: { kind: "unknown" },
};

const HOWS: { [K in How["kind"]]: Extract<How, { kind: K }> } = {
	decided: { kind: "decided", decision: "allow" },
	answered: { kind: "answered", answers: [] },
	dismissed: { kind: "dismissed" },
	withdrawn: { kind: "withdrawn" },
	unknown: { kind: "unknown" },
};

const MISSING: { [K in Missing["missing"]]: Extract<Missing, { missing: K }> } = {
	bubblewrap: { missing: "bubblewrap" },
	refused: { missing: "refused", why: "why" },
	system: { missing: "system", system: "os" },
	off: { missing: "off" },
	new_git_folders: { missing: "new_git_folders" },
	unknown: { missing: "unknown" },
};

/** Where each kind of event of the protocol ends up on the screen. */
const EVENTS: Record<Event["what"], "messages" | "a mark of a message" | "work" | "behind"> = {
	said: "messages",
	gave: "work",
	began: "messages",
	ended: "messages",
	pending: "a mark of a message",
	aside: "a mark of a message",
	heard: "a mark of a message",
	removed: "messages",
	removing: "a mark of a message",
	held: "a mark of a message",
	unread: "a mark of a message",
	step: "work",
	stepped: "work",
	helper: "work",
	asked: "work",
	closed: "work",
	behind: "behind",
	stop: "work",
	turn: "work",
	judged: "work",
	mode: "work",
	notice: "work",
	runs_later: "work",
	changed: "work",
	offered: "work",
	ruled: "work",
	unknown: "work",
};

test("there is a place for every kind of event", () => {
	expect(Object.keys(EVENTS).sort()).toEqual(kinds("Event", "what"));
});

test("every kind of thing done is drawn", () => {
	expect(Object.keys(DID).sort()).toEqual(kinds("Work", "did"));
	// What was decided is in its own list, not in the thread.
	for (const [kind, work] of Object.entries(DID)) if (kind !== "judged") expect(drawn(work), kind).not.toBe("");
});

test("every notice is said, with its values", () => {
	expect(Object.keys(NOTICES).sort()).toEqual(kinds("Notice", "notice"));
	for (const [kind, notice] of Object.entries(NOTICES)) {
		const text = drawn({ did: "notice", notice });
		expect(text, kind).not.toBe("");
		if (kind !== "unknown") expect(text, kind).not.toMatch(NEWER);
		for (const value of JSON.stringify(notice).match(/(why|model|text|branch|path|tool)-\d+/g) ?? [])
			expect(text, kind).toContain(value);
	}
});

test("every request is drawn, waiting and closed every way", () => {
	expect(Object.keys(ASKS).sort()).toEqual(kinds("Ask", "kind"));
	expect(Object.keys(HOWS).sort()).toEqual(kinds("How", "kind"));
	for (const ask of Object.values(ASKS)) {
		expect(drawn({ did: "request", request: "r", ask, closed: null })).not.toBe("");
		for (const how of Object.values(HOWS)) {
			const closed: Closed = { how, by: { account: "a", device: "Telefono" }, at: 0 };
			expect(drawn({ did: "request", request: "r", ask, closed })).toContain("Telefono");
		}
	}
});

test("every missing protection is said", () => {
	expect(Object.keys(MISSING).sort()).toEqual(kinds("Missing", "missing"));
	for (const missing of Object.values(MISSING)) {
		const view = render(<Unprotected name="Portatile" missing={missing} />);
		expect(view.container.textContent).toContain("Portatile");
		cleanup();
	}
});
