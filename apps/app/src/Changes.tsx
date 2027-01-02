/* What the job of the conversation on screen changed: asked again when the conversation says it is not what it was. */
import {
	type Computer,
	type ConversationId,
	comments as keptComments,
	type Message,
	merge,
	type Reviewed,
	retry,
	review,
	reviewFile,
	setComments,
	type Work,
} from "@vera/client";
import { type Comment, checksOf, Review, sentComments, writtenComments } from "@vera/conversation";
import { type Look, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useMemo, useState } from "react";

const all = words({
	it: { publish: "Apri una pull request con queste modifiche." },
	en: { publish: "Open a pull request with these changes." },
});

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

	/** What was written and not sent: kept on the device, as the words of a field are. */
	const [drafts, setDrafts] = useState<readonly Comment[]>([]);
	const [unsaved, setUnsaved] = useState(false);
	useEffect(() => {
		let live = true;
		keptComments(conversation).then(
			(text) => {
				if (live && text) setDrafts(JSON.parse(text) as Comment[]);
			},
			() => live && setUnsaved(true),
		);
		return () => {
			live = false;
		};
	}, [conversation]);
	const keep = useCallback(
		(next: readonly Comment[]) => {
			setDrafts(next);
			setComments(conversation, next.length ? JSON.stringify(next) : "").then(
				() => setUnsaved(false),
				() => setUnsaved(true),
			);
		},
		[conversation],
	);
	const file = useCallback((path: string, whole: boolean) => reviewFile(conversation, path, whole), [conversation]);
	const checks = useMemo(() => checksOf(work), [work]);
	const comments = useMemo(() => sentComments(messages, work), [messages, work]);
	// Those that have left are not drafts any more, also when the app was closed before it could say so.
	const unsent = useMemo(
		() => drafts.filter((one) => one.begun || !comments.some((sent) => sent.id === one.id)),
		[drafts, comments],
	);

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
			drafts={unsent}
			onDrafts={keep}
			unsaved={unsaved}
			onSend={async () => {
				await retry(conversation, writtenComments(unsent.filter((one) => !one.begun)));
				keep(unsent.filter((one) => one.begun));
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
