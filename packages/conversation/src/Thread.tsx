import type { Message, Work } from "@vera/client";
import { announce, Button, Dialog, IconButton, type Look, plural, useWords, words } from "@vera/ui";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LinkContext } from "./Markdown";
import { GROUP, type Marked, Messages } from "./Messages";
import look from "./Thread.module.css";
import { Segment, segments } from "./Work";

const all = words({
	it: {
		messages: "Messaggi",
		end: "Vai alla fine",
		fresh: plural({ one: "{n} nuovo messaggio", other: "{n} nuovi messaggi" }),
		done: "Risposta completata",
		stopped: "Risposta fermata",
		failed: "Risposta non riuscita",
		leaving: "Aprire questo indirizzo?",
		open: "Apri",
		cancel: "Annulla",
	},
	en: {
		messages: "Messages",
		end: "Go to the end",
		fresh: plural({ one: "{n} new message", other: "{n} new messages" }),
		done: "The answer is complete",
		stopped: "The answer was stopped",
		failed: "The answer failed",
		leaving: "Open this address?",
		open: "Open",
		cancel: "Cancel",
	},
});

/** A scroll this soon after a finger, a wheel or a key is theirs. */
const ACTING_MS = 1000;

/** Closer to the end than this is at the end: a finger rarely stops on the last dot. */
const AT_END = 8;

/** When the browser has nothing better to do, or soon where it cannot say. */
const later = (work: () => void): (() => void) => {
	if (typeof requestIdleCallback === "function") {
		const id = requestIdleCallback(work, { timeout: 200 });
		return () => cancelIdleCallback(id);
	}
	const id = setTimeout(work, 16);
	return () => clearTimeout(id);
};

/** How far down the scrolled text a part of it is, whatever is on the screen. */
const offsetOf = (part: Element, scroller: HTMLElement) =>
	part.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;

/** The first message that is at least partly on the screen, and where it is in the text. */
function firstSeen(scroller: HTMLElement): { row: Element; offset: number } | undefined {
	const groups = scroller.querySelector("[data-groups]")?.children;
	if (!groups) return undefined;
	const top = scroller.getBoundingClientRect().top;
	// Thousands of messages are a few hundred groups, and the one wanted is found by halving.
	let [low, high] = [0, groups.length];
	while (low < high) {
		const middle = (low + high) >> 1;
		if ((groups[middle] as Element).getBoundingClientRect().bottom > top) high = middle;
		else low = middle + 1;
	}
	for (const row of groups[low]?.children ?? []) {
		if (row.getBoundingClientRect().bottom > top) return { row, offset: offsetOf(row, scroller) };
	}
	return undefined;
}

/**
 * The scrolling part of a conversation. It stays at the end only for who is at the end; otherwise what they are reading
 * stays where it is while text grows above or below it. All of it is in the page, so it can be selected, searched and
 * read by a screen reader; what is off the screen is only not laid out. A long one is built from the end, a group at a
 * time, without keeping the person waiting.
 */
export function Thread({
	messages,
	agent,
	face,
	sent = 0,
	onOpenLink,
	onCancel,
	work,
	marked,
	children,
}: {
	messages: readonly Message[];
	agent: string;
	face?: Look | undefined;
	/** Grows each time the person sends: they want to see what they sent. */
	sent?: number;
	/** Opens an address the person has read and confirmed. */
	onOpenLink(address: string): void;
	onCancel?: ((message: Message) => void) | undefined;
	/** What the agent did. It is drawn inside a `LiveContext`. */
	work?: readonly Work[] | undefined;
	marked?: Marked | undefined;
	/** What follows the last message: what was refused, what is still to come. */
	children?: ReactNode;
}) {
	const say = useWords(all);
	const scroller = useRef<HTMLElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const stuck = useRef(true);
	/** The last position seen: a smaller one that nothing of ours asked for is the person scrolling up. */
	const at = useRef(0);
	/** How tall the scrolling part was then, and the text in it. */
	const box = useRef({ seen: 0, text: 0 });
	const anchor = useRef<{ row: Element; offset: number }>(undefined);
	/** How many messages there were when the person left the end, nothing while they are there. */
	const [left, setLeft] = useState<number>();
	const [address, setAddress] = useState<string>();
	/* The question about an address is a step of the history of its own, so that back closes it and nothing else. */
	const asking = useRef(false);
	const ask = useCallback((next: string) => {
		asking.current = true;
		history.pushState({ ...history.state, asking: true }, "");
		setAddress(next);
	}, []);
	const answered = useCallback(() => {
		setAddress(undefined);
		// Once: a second step back would leave the conversation.
		if (asking.current) history.back();
		asking.current = false;
	}, []);
	useEffect(() => {
		const back = () => {
			asking.current = false;
			setAddress(undefined);
		};
		addEventListener("popstate", back);
		return () => removeEventListener("popstate", back);
	}, []);

	const groups = Math.ceil(messages.length / GROUP);
	/** The first group that is drawn. */
	const [from, setFrom] = useState<number>();
	if (from === undefined && groups > 0) setFrom(Math.max(0, groups - 2));
	const first = Math.min(from ?? 0, Math.max(0, groups - 1));

	const count = useRef(messages.length);
	count.current = messages.length;

	const measure = useCallback(() => {
		const node = scroller.current;
		return node ? node.scrollHeight - node.clientHeight - node.scrollTop < AT_END : true;
	}, []);
	const remember = useCallback(() => {
		const node = scroller.current;
		if (node) anchor.current = stuck.current ? undefined : firstSeen(node);
	}, []);
	const leave = useCallback((away: boolean) => {
		stuck.current = !away;
		setLeft((was) => (away ? (was ?? count.current) : undefined));
	}, []);
	/** When the person last did something that scrolls. */
	const acted = useRef(Number.NEGATIVE_INFINITY);
	/** What changed in the text since the place was last noted. */
	const changes = useRef<{ observer: MutationObserver; any: boolean }>(undefined);
	useLayoutEffect(() => {
		const observer = new MutationObserver(() => {
			if (changes.current) changes.current.any = true;
		});
		changes.current = { observer, any: false };
		if (content.current)
			observer.observe(content.current, { subtree: true, childList: true, characterData: true, attributes: true });
		return () => observer.disconnect();
	}, []);
	/**
	 * Whether the person went up. What is on the screen also moves by itself, when the part becomes taller or something
	 * in the text goes away for a moment, as a line of a message that gives way to another: after such a change only a
	 * finger, a wheel or a key says that it was them.
	 */
	const scrolledUp = useCallback((node: HTMLElement) => {
		if (node.scrollTop >= at.current - 1) return false;
		if (performance.now() - acted.current < ACTING_MS) return true;
		const changed = changes.current;
		if (changed?.observer.takeRecords().length) changed.any = true;
		return !changed?.any && node.clientHeight <= box.current.seen && node.scrollHeight >= box.current.text;
	}, []);
	const note = useCallback((node: HTMLElement) => {
		at.current = node.scrollTop;
		box.current = { seen: node.clientHeight, text: node.scrollHeight };
		if (changes.current) {
			changes.current.observer.takeRecords();
			changes.current.any = false;
		}
	}, []);
	const forCard = useRef(false);
	/** The requests whose card has been placed once. */
	const placed = useRef(new Set<string>());
	useEffect(() => {
		const node = scroller.current;
		const reading = () => leave(true);
		const answered = () => {
			at.current = 0;
			leave(false);
		};
		node?.addEventListener("vera-reading", reading);
		node?.addEventListener("vera-answered", answered);
		return () => {
			node?.removeEventListener("vera-reading", reading);
			node?.removeEventListener("vera-answered", answered);
		};
	}, [leave]);
	/** Puts the screen back where the person had it, after anything changed its height. */
	const hold = useCallback(() => {
		const node = scroller.current;
		if (!node) return;
		// Scrolled up, and not heard of yet: theirs, not ours to undo.
		if (stuck.current && scrolledUp(node) && !measure()) leave(true);
		// The end was left for a card, not by the person: it is followed again once nothing waits.
		if (forCard.current && !node.querySelector("[data-waiting]")) {
			forCard.current = false;
			leave(false);
		}
		if (stuck.current) {
			node.scrollTop = node.scrollHeight;
			// A card that has just come and does not fit is read from its top, and the end is not followed meanwhile.
			const card = [...node.querySelectorAll<HTMLElement>("[data-waiting]")].at(-1);
			const request = card?.dataset.request;
			if (card && request && !placed.current.has(request)) {
				placed.current.add(request);
				const top = offsetOf(card, node);
				if (top < node.scrollTop - 1) {
					node.scrollTop = top;
					leave(true);
					forCard.current = true;
				}
			}
		} else {
			// Where the browser holds the place by itself it is left to it, which does not stop a finger's scrolling. It
			// does not at the very top, where older messages arrive.
			const mine = !CSS.supports("overflow-anchor", "auto") || node.scrollTop < 1;
			if (mine && anchor.current?.row.isConnected) {
				const moved = offsetOf(anchor.current.row, node) - anchor.current.offset;
				if (Math.abs(moved) >= 1) node.scrollTop += moved;
			}
			remember();
		}
		note(node);
	}, [measure, remember, leave, scrolledUp, note]);

	const sentBefore = useRef(sent);
	useLayoutEffect(() => {
		if (sent !== sentBefore.current) {
			sentBefore.current = sent;
			leave(false);
			at.current = 0;
		}
		hold();
	});
	useLayoutEffect(() => {
		const resized = new ResizeObserver(hold);
		if (scroller.current) resized.observe(scroller.current);
		if (content.current) resized.observe(content.current);
		return () => resized.disconnect();
	}, [hold]);

	// The older groups, one at a time.
	useEffect(() => {
		if (!first) return;
		return later(() => {
			// Scrolled up and not heard of yet: seen before anything changes above, or it cannot be told any more.
			const node = scroller.current;
			if (node && stuck.current && scrolledUp(node) && !measure()) leave(true);
			remember();
			// Each piece costs more the more is there, so a long conversation is built in larger ones.
			setFrom(Math.max(0, first - Math.min(4, 1 + Math.floor((groups - first) / 20))));
		});
	}, [first, groups, remember, measure, leave, scrolledUp]);

	// An answer that ends is told to whoever does not see the screen; each piece of it would be noise. It is found by
	// its id: something may have been written after it.
	const writing = useRef<string>(undefined);
	useEffect(() => {
		const was = writing.current && messages.findLast((message) => message.id === writing.current);
		if (was && typeof was.state === "object") announce(say[was.state.over]);
		writing.current = messages.findLast((message) => message.state === "writing")?.id;
	}, [messages, say]);

	const cancel = useRef(onCancel);
	cancel.current = onCancel;
	const takeBack = useCallback((message: Message) => cancel.current?.(message), []);

	const by = useMemo(() => segments(work ?? []), [work]);
	// What comes after a message that is not here yet, or no more, is not lost.
	// Not for each piece of an answer: which ids there are changes only when messages come or go.
	const many = messages.length;
	const newest = messages.at(-1)?.id;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the count and the newest id stand for the list
	const ids = useMemo(
		() => (by.size ? new Set<string | null>(messages.map((message) => message.id)) : undefined),
		[many, newest, by],
	);
	const orphans = [...by].filter(([after]) => after !== null && !ids?.has(after)).flatMap(([, items]) => items);
	const head = first === 0 ? by.get(null) : undefined;

	const act = () => {
		acted.current = performance.now();
	};

	const fresh = left === undefined ? 0 : Math.max(0, messages.length - left);
	return (
		<div className={look.thread}>
			{/* Focusable, so that the arrows and the page keys scroll it. */}
			<section
				ref={scroller}
				className={look.scroller}
				aria-label={say.messages}
				data-at-end={left === undefined || undefined}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a part that scrolls has to be reached
				tabIndex={0}
				onWheel={act}
				onTouchStart={act}
				onTouchMove={act}
				onKeyDown={act}
				onPointerDown={act}
				onScroll={() => {
					const node = scroller.current as HTMLElement;
					if (measure()) leave(false);
					else if (scrolledUp(node)) {
						// Gone up on their own: where they are is theirs.
						forCard.current = false;
						leave(true);
					}
					// Moved away from the end without the person: back there.
					else if (stuck.current && node.scrollTop < at.current - 1) return hold();
					note(node);
					remember();
				}}
			>
				<div ref={content} className={look.content}>
					<LinkContext value={ask}>
						{head && <Segment items={head} />}
						<Messages
							messages={messages}
							agent={agent}
							face={face}
							from={first}
							onCancel={onCancel && takeBack}
							work={by}
							marked={marked}
						/>
						{orphans.length > 0 && <Segment items={orphans} />}
					</LinkContext>
					{children}
				</div>
			</section>
			{left !== undefined && (
				<IconButton
					icon="down"
					label={fresh ? say.fresh(fresh) : say.end}
					className={look.jump ?? ""}
					// Drawn, not written: the name says it in words.
					data-count={fresh || undefined}
					// What is under it has not been seen.
					data-covers=""
					onClick={() => {
						leave(false);
						at.current = 0;
						hold();
						// The button goes away with the focus: it goes to what was scrolled.
						scroller.current?.focus({ preventScroll: true });
					}}
				/>
			)}
			<Dialog open={address !== undefined} onClose={answered} title={say.leaving}>
				<p className={look.address}>{address}</p>
				<div className={look.actions}>
					<Button kind="quiet" data-autofocus="" onClick={answered}>
						{say.cancel}
					</Button>
					<Button
						kind="main"
						onClick={() => {
							if (address) onOpenLink(address);
							answered();
						}}
					>
						{say.open}
					</Button>
				</div>
			</Dialog>
		</div>
	);
}
