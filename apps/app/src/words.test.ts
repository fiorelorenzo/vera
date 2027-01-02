// @vitest-environment node
/* Thousands of random orders of what a person does with their words, at the field's own code with the core stood in:
   no text is lost, and none is there twice. */
import type { Asked, Returned } from "@vera/client";
import { expect, test, vi } from "vitest";
import { begin, writeAsNew } from "./actions";
import { Drafts, type Field } from "./drafts";

/** What the device keeps. A conversation that is `starting` has not reached the server yet. */
type Disk = {
	chats: Map<string, { starting: boolean }>;
	drafts: Map<Field, string>;
	messages: { conversation: string; id: string; text: string; waiting: boolean }[];
	returned: Returned[];
	/** What the server has of the words for an agent: those the agent has read cannot be taken back. */
	server: Map<string, { text: string; read: boolean }>;
};

const core = vi.hoisted(() => ({
	/** Commands asked and not yet done: the core does them one at a time, in the order they came. */
	queue: [] as (() => void)[],
	run: <T>(command: () => T) =>
		new Promise<T>((resolve, reject) => {
			core.queue.push(() => {
				try {
					resolve(command());
				} catch (problem) {
					reject(problem);
				}
			});
		}),
	commands: {} as Record<string, (...args: never[]) => unknown>,
}));

vi.mock("@vera/client", () => {
	const command =
		(name: string) =>
		(...args: never[]) =>
			core.run(() => core.commands[name]?.(...args));
	return {
		setDraft: command("setDraft"),
		say: command("say"),
		start: command("start"),
		startWith: command("start"),
		dismiss: command("dismiss"),
		takeBack: command("takeBack"),
	};
});

/** The same numbers for the same seed. */
const random = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const tokens = (text: string): string[] => text.match(/‹\d+›/g) ?? [];
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One order of things. Answers what went wrong, with what was done to get there. */
async function order(seed: number): Promise<string | undefined> {
	const chance = random(seed);
	const pick = <T>(all: readonly T[]) => all[Math.floor(chance() * all.length)] as T;
	const disk: Disk = {
		chats: new Map([["c0", { starting: false }]]),
		drafts: new Map(),
		messages: [],
		returned: [],
		server: new Map(),
	};
	let next = 1;
	let full = false;
	let offline = false;
	const done: string[] = [];

	/* Words that could no longer be called back are in the field too, and the person is told. */
	const mayBeRead = new Set<string>();
	const kept = () =>
		tokens(
			[
				...disk.drafts.values(),
				...disk.messages.map((m) => m.text),
				...disk.returned.map((r) => (r.asked.kind === "message" ? r.text : "")),
				// What the server has and the device no longer holds as its own.
				...[...disk.server].filter(([id]) => !disk.messages.some((m) => m.id === id)).map(([, m]) => m.text),
			].join(" "),
		);
	const written = new Set<string>();
	const durable = new Set<string>();
	/* What may be missing: it was never saved when the app was stopped. */
	const mayBeLost = new Set<string>();
	/* What may be twice: it was between two places when the app was stopped, or when the disk filled or emptied. */
	const mayBeTwice = new Set<string>();
	/* Texts on their way from one place to another. */
	const moving = new Set<{ text: string }>();
	const between = () => {
		for (const { text } of moving) for (const token of tokens(text)) mayBeTwice.add(token);
	};
	const move = (text: string, doing: () => Promise<unknown>) => {
		const held = { text };
		moving.add(held);
		doing()
			.catch(() => {})
			.finally(() => moving.delete(held));
	};

	const write = () => {
		if (full) throw "storage";
	};
	core.queue = [];
	core.commands = {
		setDraft: (field: Field, text: string) => {
			if (field && !disk.chats.has(field)) throw "unknown";
			write();
			if (text) disk.drafts.set(field, text);
			else disk.drafts.delete(field);
		},
		say: (conversation: string, text: string, field: Field) => {
			if (!disk.chats.has(conversation)) throw "unknown";
			write();
			if (chance() < 0.25) throw "storage";
			const waiting = offline || (disk.chats.get(conversation)?.starting ?? false);
			disk.messages.push({ conversation, id: `m${next++}`, text, waiting });
			disk.drafts.delete(field);
		},
		takeBack: (conversation: string, id: string) => {
			write();
			disk.messages = disk.messages.filter((m) => m.id !== id || m.conversation !== conversation);
			// As the core does: the item goes from the queue whether it was refused or not.
			disk.returned = disk.returned.filter((r) => r.asked.kind !== "message" || r.asked.message !== id);
			const there = disk.server.get(id);
			if (there && !there.read) disk.server.delete(id);
			else if (there) for (const token of tokens(there.text)) mayBeRead.add(token);
		},
		start: () => {
			write();
			const id = `c${next++}`;
			disk.chats.set(id, { starting: offline });
			return id;
		},
		dismiss: (asked: Asked) => {
			write();
			// Without an agent nothing can call back what has left: the field holds a copy, and the person is told.
			const left = asked.kind === "message" ? disk.server.get(asked.message) : undefined;
			for (const token of tokens(left?.text ?? "")) mayBeRead.add(token);
			disk.returned = disk.returned.filter((r) => JSON.stringify(r.asked) !== JSON.stringify(asked));
			if (asked.kind === "message") disk.messages = disk.messages.filter((m) => m.id !== asked.message);
			// What was begun in a conversation that was never there goes with its refusal.
			else if (asked.kind === "conversation" && !disk.chats.has(asked.conversation))
				disk.drafts.delete(asked.conversation);
		},
	};

	const open = () =>
		new Drafts(
			[...disk.drafts].map(([conversation, text]) => ({ conversation, text, files: [] })),
			() => {},
		);
	let drafts = open();
	const fields = (): Field[] => [null, ...disk.chats.keys()];

	const step = () => {
		if (core.queue.length) done.push("the core does one thing");
		core.queue.shift()?.();
	};

	const type = () => {
		const field = pick(fields());
		const token = `‹${next++}›`;
		written.add(token);
		const text = drafts.read(field);
		done.push(`type ${token} in ${field}`);
		drafts.write(field, text ? `${text} ${token}` : token).catch(() => {});
	};
	const send = () => {
		const field = pick(fields());
		const text = drafts.read(field);
		if (!text) return;
		done.push(`send ${field} ${text}`);
		const doing = drafts;
		move(text, () =>
			doing.send(field, async (words) => {
				if (field) await core.run(() => core.commands.say?.(...([field, words, field] as never[])));
				else await begin(doing, "s1", 200, words);
			}),
		);
	};
	/* A message leaves, and the line may drop before the answer: the device still shows it as waiting. */
	const leave = () => {
		const waiting = disk.messages.filter((m) => m.waiting && !disk.chats.get(m.conversation)?.starting);
		if (offline || !waiting.length) return;
		const message = pick(waiting);
		done.push(`${message.id} leaves`);
		if (!disk.server.has(message.id)) disk.server.set(message.id, { text: message.text, read: false });
		// The answer came: the device lets go of it.
		if (chance() < 0.5) disk.messages = disk.messages.filter((m) => m !== message);
	};
	const read = () => {
		const unread = [...disk.server.values()].filter((m) => !m.read);
		if (unread.length) pick(unread).read = true;
	};
	/* Cancel and Edit of a message that is waiting. */
	const cancel = () => {
		const waiting = disk.messages.filter((m) => m.waiting && disk.chats.has(m.conversation));
		if (!waiting.length) return;
		const message = pick(waiting);
		done.push(`cancel ${message.id} ${message.text}`);
		const asked: Asked = { kind: "message", conversation: message.conversation, message: message.id };
		// A conversation with an agent is asked to take the words back; the others only forget them.
		const agent = message.conversation !== "c0";
		move(message.text, () =>
			drafts.reclaim(
				message.conversation,
				message.text,
				asked,
				agent
					? () =>
							core.run(() =>
								core.commands.takeBack?.(...([message.conversation, message.id] as never[])),
							) as Promise<void>
					: undefined,
			),
		);
	};
	const writeAgain = () => {
		if (!disk.returned.length) return;
		const back = pick(disk.returned);
		done.push(`write again ${JSON.stringify(back.asked)} ${back.text}`);
		const all = [...disk.returned];
		const begun = drafts.read(back.conversation);
		const text = [...all.filter((r) => r.conversation === back.conversation).map((r) => r.text), begun].join(" ");
		if (disk.chats.has(back.conversation))
			move(back.text, () => drafts.reclaim(back.conversation, back.text, back.asked));
		else move(text, () => writeAsNew(drafts, all, back));
	};
	/* The server says no to a message that waits, or to a conversation and everything in it. */
	const refuse = () => {
		const waiting = disk.messages.filter((m) => m.waiting);
		const starting = [...disk.chats].filter(([, chat]) => chat.starting).map(([id]) => id);
		const message = (m: (typeof waiting)[number]): Returned => ({
			asked: { kind: "message", conversation: m.conversation, message: m.id },
			conversation: m.conversation,
			text: m.text,
			files: [],
			why: "not_allowed",
		});
		if (starting.length && chance() < 0.5) {
			const conversation = pick(starting);
			done.push(`refuse conversation ${conversation}`);
			const theirs = disk.messages.filter((m) => m.conversation === conversation);
			disk.returned.push(
				{
					asked: { kind: "conversation", conversation },
					conversation,
					text: "a name",
					files: [],
					why: "not_allowed",
				},
				...theirs.map(message),
			);
			disk.messages = disk.messages.filter((m) => m.conversation !== conversation);
			disk.chats.delete(conversation);
			return;
		}
		// What the server has already taken is not refused any more.
		const held = waiting.filter((m) => !disk.chats.get(m.conversation)?.starting && !disk.server.has(m.id));
		if (!held.length) return;
		const one = pick(held);
		done.push(`refuse ${one.id}`);
		disk.messages = disk.messages.filter((m) => m !== one);
		disk.returned.push(message(one));
	};
	const restart = () => {
		done.push("restart");
		between();
		const saved = kept();
		for (const token of written) if (!saved.includes(token) && !durable.has(token)) mayBeLost.add(token);
		core.queue = [];
		moving.clear();
		drafts = open();
	};
	const disks = () => {
		full = !full;
		done.push(full ? "the disk fills" : "the disk has room");
		between();
	};
	const line = () => {
		offline = !offline;
		done.push(offline ? "offline" : "online");
	};

	const things: [number, () => void][] = [
		[14, type],
		[10, send],
		[30, step],
		[8, cancel],
		[4, leave],
		[2, read],
		[6, writeAgain],
		[5, refuse],
		[2, restart],
		[2, disks],
		[3, line],
	];
	const weights = things.reduce((sum, [weight]) => sum + weight, 0);
	const look = async () => {
		await settled();
		for (const token of kept()) durable.add(token);
	};
	const drain = async () => {
		// What was only just asked reaches the core once the page has gone on.
		await look();
		while (core.queue.length) {
			step();
			await look();
		}
	};
	const length = 10 + Math.floor(chance() * 60);
	for (let i = 0; i < length; i++) {
		let at = chance() * weights;
		things.find(([weight]) => {
			at -= weight;
			return at < 0;
		})?.[1]();
		await look();
	}
	full = false;
	await drain();
	// What was refused with its conversation is written again, which also saves what was only on the screen of it.
	for (const back of disk.returned.filter((r) => r.asked.kind === "conversation"))
		writeAsNew(drafts, [...disk.returned], back).catch(() => {});
	await drain();
	// The person's next keystroke in each field saves what a full disk had left only on the screen.
	for (const field of fields()) if (drafts.read(field)) drafts.write(field, drafts.read(field)).catch(() => {});
	await drain();

	const saved = kept();
	for (const token of written) {
		const times = saved.filter((other) => other === token).length;
		if ((times === 0 && !mayBeLost.has(token)) || (times > 1 && !mayBeTwice.has(token) && !mayBeRead.has(token)))
			return `seed ${seed}: ${token} is there ${times} times\n${done.join("\n")}`;
	}
}

test("no order of things loses or doubles what a person wrote", async () => {
	const wrong: string[] = [];
	for (let seed = 1; seed <= 4000; seed++) {
		const found = await order(seed);
		if (found) wrong.push(found);
	}
	// The shortest of them is the one to read.
	expect({ orders: wrong.length, one: wrong.sort((a, b) => a.length - b.length)[0] }).toEqual({
		orders: 0,
		one: undefined,
	});
}, 60_000);
