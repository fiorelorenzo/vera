/* What the job of the conversation on screen changed: asked again when the conversation says it is not what it was. */
import {
	type Computer,
	type ConversationId,
	type Message,
	merge,
	type Reviewed,
	retry,
	review,
	reviewFile,
	type Work,
} from "@vera/client";
import { type Comment, checksOf, Review, sentComments, writtenComments } from "@vera/conversation";
import { type Look, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useMemo, useState } from "react";

const all = words({
	it: { publish: "Apri una pull request con queste modifiche." },
	en: { publish: "Open a pull request with these changes." },
});

/** Comments written and not sent, kept while the app is open, whatever is on screen. */
const written = new Map<ConversationId, readonly Comment[]>();

/** What of the work says the list is not the one it was. */
const moved = (one: Work) =>
	one.did === "changed" ||
	(one.did === "notice" && ["merged", "not_merged", "published", "committed"].includes(one.notice.notice));

export function Changes({
	conversation,
	messages,
	work,
	agent,
	face,
	computer,
	online,
	onOpenLink,
	onClose,
}: {
	conversation: ConversationId;
	messages: readonly Message[];
	work: readonly Work[];
	agent: string;
	face: Look;
	computer: Computer | null | undefined;
	online: boolean;
	onOpenLink(address: string): void;
	onClose(): void;
}) {
	const say = useWords(all);
	const [loaded, setLoaded] = useState<Reviewed>();
	const [failed, setFailed] = useState(false);
	const [tries, setTries] = useState(0);
	const version = work.findLast(moved)?.n ?? 0;
	// biome-ignore lint/correctness/useExhaustiveDependencies: another change, another line, or another try asks again
	useEffect(() => {
		let live = true;
		setFailed(false);
		review(conversation).then(
			(found) => {
				if (!live) return;
				// Without a line what was here stays.
				if (found) setLoaded(found);
				else setFailed(true);
			},
			() => live && setFailed(true),
		);
		return () => {
			live = false;
		};
	}, [conversation, version, online, tries]);

	const [drafts, setDrafts] = useState(() => written.get(conversation) ?? []);
	const keep = useCallback(
		(next: readonly Comment[]) => {
			if (next.length) written.set(conversation, next);
			else written.delete(conversation);
			setDrafts(next);
		},
		[conversation],
	);
	const file = useCallback((path: string, whole: boolean) => reviewFile(conversation, path, whole), [conversation]);
	const checks = useMemo(() => checksOf(work), [work]);
	const comments = useMemo(() => sentComments(messages, work), [messages, work]);

	// What was asked of the commits is on its way until the conversation says what came of it.
	const [asked, setAsked] = useState<{ what: "merge" | "publish"; at: number }>();
	const [unasked, setUnasked] = useState(false);
	const last = work.at(-1)?.n ?? 0;
	useEffect(() => {
		if (!asked) return;
		const answered = work.some(
			(one) =>
				one.n > asked.at &&
				(asked.what === "merge"
					? one.did === "notice" && ["merged", "not_merged", "failed"].includes(one.notice.notice)
					: one.did === "request" || one.did === "turn"),
		);
		if (answered) setAsked(undefined);
	}, [work, asked]);
	const ask = (what: "merge" | "publish", doing: Promise<unknown>) => {
		setAsked({ what, at: last });
		setUnasked(false);
		doing.catch(() => {
			setAsked(undefined);
			setUnasked(true);
		});
	};

	return (
		<Review
			loaded={loaded}
			failed={failed && !loaded}
			onRetry={() => setTries(tries + 1)}
			agent={agent}
			face={face}
			asleep={computer?.on === false}
			file={file}
			checks={checks}
			comments={comments}
			drafts={drafts}
			onDrafts={keep}
			onSend={async () => {
				await retry(conversation, writtenComments(drafts));
				keep([]);
			}}
			yours
			merging={asked?.what === "merge"}
			onMerge={() => ask("merge", merge(conversation))}
			publishing={asked?.what === "publish"}
			onPublish={() => ask("publish", retry(conversation, say.publish))}
			unasked={unasked}
			onOpenLink={onOpenLink}
			onClose={onClose}
		/>
	);
}
