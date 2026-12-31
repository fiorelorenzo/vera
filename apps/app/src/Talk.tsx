import {
	type Connection,
	type ConversationId,
	dismiss,
	type Limits,
	type Listed,
	type Message,
	openLink,
	type Returned,
	say as send,
	watchConversation,
} from "@vera/client";
import { Refused, Thread } from "@vera/conversation";
import { announce, EmptyState, Notice, useWords, words } from "@vera/ui";
import { useEffect, useState } from "react";
import { Composer } from "./Composer";
import type { Drafts } from "./drafts";
import look from "./Talk.module.css";

const all = words({
	it: {
		agent: "Agente",
		write: "Scrivi un messaggio",
		catching: "Sto recuperando i messaggi…",
		later: "Il resto arriva quando torna la connessione.",
		empty: "Ancora nessun messaggio.",
		unreadable: "Questa conversazione non si può leggere dalla copia sul dispositivo. Chiudi Vera e riaprila.",
		goneTitle: "Conversazione non disponibile",
		gone: "Non esiste più, oppure non hai più accesso.",
		notOpened: "Il sistema non ha aperto l'indirizzo.",
		close: "Chiudi avviso",
	},
	en: {
		agent: "Agent",
		write: "Write a message",
		catching: "Fetching the messages…",
		later: "The rest arrives when the connection is back.",
		empty: "No messages yet.",
		unreadable: "This conversation cannot be read from the copy on the device. Close Vera and open it again.",
		goneTitle: "Conversation not available",
		gone: "It no longer exists, or you no longer have access.",
		notOpened: "The system did not open the address.",
		close: "Close the notice",
	},
});

/** Said only when it lasts: a moment of catching up is not news. */
function useLasting(on: boolean, after: number): boolean {
	const [lasting, setLasting] = useState(false);
	useEffect(() => {
		if (!on) return;
		const timer = window.setTimeout(() => setLasting(true), after);
		return () => {
			window.clearTimeout(timer);
			setLasting(false);
		};
	}, [on, after]);
	return on && lasting;
}

/** One conversation: what was said, and the field. */
export function Talk({
	id,
	listed,
	gone,
	returned,
	drafts,
	limits,
	connection,
	focus,
	onRewriteAsNew,
}: {
	id: ConversationId;
	listed: Listed | undefined;
	/** It was here and is no more. */
	gone: boolean;
	returned: readonly Returned[];
	drafts: Drafts;
	limits: Limits;
	connection: Connection;
	focus: boolean;
	/** For what cannot be written here any more. */
	onRewriteAsNew(returned: Returned): void;
}) {
	const say = useWords(all);
	const [messages, setMessages] = useState<readonly Message[]>();
	const [unreadable, setUnreadable] = useState(false);
	const [sent, setSent] = useState(0);
	/** Makes the field again when its text is put there from outside it. */
	const [filled, setFilled] = useState(0);
	const [notOpened, setNotOpened] = useState(false);

	useEffect(() => watchConversation(id, setMessages, () => setUnreadable(true)), [id]);

	const behind = !gone && !!listed && !listed.waiting && (listed.behind || (messages?.length === 0 && listed.last > 0));
	const catching = useLasting(behind, 600);

	const cancel = (message: Message) => {
		dismiss({ kind: "message", conversation: id, message: message.id }).then(() => {
			// Nothing written is thrown away by one press: it goes back to the field, unless something is there.
			if (drafts.read(id)) return;
			drafts.write(id, message.text).catch(() => {});
			setFilled((n) => n + 1);
		});
	};
	const rewrite = (back: Returned) => {
		if (gone) {
			onRewriteAsNew(back);
			return;
		}
		drafts.restore(id, back.text).catch(() => {});
		setFilled((n) => n + 1);
		dismiss(back.asked);
	};
	// The messages of a gone conversation come back with it, and are shown as refused.
	const shown = gone ? [] : (messages ?? []);
	const after = (
		<>
			{catching && (
				<p className={look.quiet} role="status">
					{connection === "online" ? say.catching : say.later}
				</p>
			)}
			{returned.map((back) => (
				<Refused
					key={back.asked.kind === "message" ? back.asked.message : back.conversation}
					of={back.asked.kind === "message" ? "message" : "conversation"}
					text={back.text}
					why={back.why}
					onRewrite={() => rewrite(back)}
					onRemove={() => dismiss(back.asked)}
				/>
			))}
		</>
	);
	return (
		<div className={look.talk}>
			{unreadable ? (
				<EmptyState failed title={say.goneTitle}>
					{say.unreadable}
				</EmptyState>
			) : (
				<Thread
					messages={shown}
					agent={say.agent}
					sent={sent}
					onCancel={cancel}
					onOpenLink={(address) => {
						setNotOpened(false);
						openLink(address).catch(() => {
							setNotOpened(true);
							announce(say.notOpened);
						});
					}}
				>
					{gone && <EmptyState title={say.goneTitle}>{say.gone}</EmptyState>}
					{!gone && messages?.length === 0 && !behind && returned.length === 0 && (
						<p className={look.quiet}>{say.empty}</p>
					)}
					{after}
				</Thread>
			)}
			<div className={look.foot}>
				{notOpened && (
					<Notice tone="warning" action={{ label: say.close, onAct: () => setNotOpened(false) }}>
						{say.notOpened}
					</Notice>
				)}
				{!gone && (
					<Composer
						key={filled}
						drafts={drafts}
						field={id}
						limits={limits}
						placeholder={say.write}
						focus={focus}
						onSend={async (text) => {
							await send(id, text);
							setSent((n) => n + 1);
						}}
					/>
				)}
			</div>
		</div>
	);
}
