/** The door between the interface and the Rust core. No other package knows that the core is reached through Tauri. */
import { invoke } from "@tauri-apps/api/core";
import type { About } from "./generated/About";
import type { Asked } from "./generated/Asked";
import type { Change } from "./generated/Change";
import type { Connection } from "./generated/Connection";
import type { ConversationId } from "./generated/ConversationId";
import type { Draft } from "./generated/Draft";
import type { Listing } from "./generated/Listing";
import type { Message } from "./generated/Message";
import type { MessageId } from "./generated/MessageId";
import type { Reach } from "./generated/Reach";
import type { SpaceId } from "./generated/SpaceId";
import { type Failed, type Stop, watch } from "./watch";

export type { About } from "./generated/About";
export type { AccountId } from "./generated/AccountId";
export type { AgentId } from "./generated/AgentId";
export type { Asked } from "./generated/Asked";
export type { Author } from "./generated/Author";
export type { Connection } from "./generated/Connection";
export type { ConversationId } from "./generated/ConversationId";
export type { Draft } from "./generated/Draft";
export type { Ending } from "./generated/Ending";
export type { Listed } from "./generated/Listed";
export type { ListedComputer } from "./generated/ListedComputer";
export type { Listing } from "./generated/Listing";
export type { Message } from "./generated/Message";
export type { MessageId } from "./generated/MessageId";
export type { Problem } from "./generated/Problem";
export type { ProgramDevice } from "./generated/ProgramDevice";
export type { Reach } from "./generated/Reach";
export type { Refusal } from "./generated/Refusal";
export type { Returned } from "./generated/Returned";
export type { Role } from "./generated/Role";
export type { Space } from "./generated/Space";
export type { SpaceId } from "./generated/SpaceId";
export type { SpaceKind } from "./generated/SpaceKind";
export type { Stands } from "./generated/Stands";
export type { State } from "./generated/State";
export type { Summary } from "./generated/Summary";
export type { Unseen } from "./generated/Unseen";

export const about = () => invoke<About>("about");

export * from "./files";
export * from "./here";
export * from "./models";
export type { Failed, Stop } from "./watch";
export * from "./way";
export * from "./work";

/** Tells the core not to wait any longer before it tries again. */
export const networkBack = () => invoke<void>("network_back");

/** Tells the core whether the window can be seen, now and on every change: a phone is not kept awake for nobody. */
export function followVisibility(): Stop {
	const tell = () => void invoke("in_view", { inView: document.visibilityState === "visible" });
	document.addEventListener("visibilitychange", tell);
	tell();
	return () => document.removeEventListener("visibilitychange", tell);
}

/** Where the connection stands. While somebody watches, the core also hears when the system finds a network again. */
export function watchConnection(on: (connection: Connection) => void, failed: Failed): Stop {
	const back = () => void networkBack();
	addEventListener("online", back);
	const stop = watch("watch_connection", {}, on, failed);
	return () => {
		removeEventListener("online", back);
		stop();
	};
}

/** The list of conversations: the whole of it now, and again whenever it changes. */
export const watchList = (on: (list: Listing) => void, failed: Failed): Stop => watch("watch_list", {}, on, failed);

/**
 * The messages of a conversation, those waiting at the end. A message that did not change is the same object as before,
 * so that only what changed is drawn again. While it is watched, this conversation is brought up to date first.
 */
export function watchConversation(
	conversation: ConversationId,
	on: (messages: readonly Message[]) => void,
	failed: Failed,
): Stop {
	let messages: readonly Message[] = [];
	const apply = (changes: Change[]) => {
		if (changes.some((change) => change.change === "unreadable")) return failed("storage");
		messages = changed(messages, changes);
		on(messages);
	};
	return watch("watch_conversation", { conversation }, apply, failed);
}

function changed(messages: readonly Message[], changes: Change[]): Message[] {
	const next = messages.slice();
	for (const change of changes) {
		if (change.change === "from") {
			next.length = change.from;
			for (const message of change.messages) next.push(message);
		} else if (change.change === "grew") {
			const at = next.findLastIndex((message) => message.id === change.message);
			const message = next[at];
			if (message) next[at] = { ...message, text: message.text + change.text };
		}
	}
	return next;
}

/** Starts a conversation. It is in the list at once, waiting until the server has it. */
export const start = (space: SpaceId, title: string, reach: Reach) =>
	invoke<ConversationId>("start", { space, title, reach });

/**
 * Writes a message. It is safe on the device when this resolves, and leaves when it can; the draft of the field it was
 * written in is gone with it. `null` is the field that starts a new conversation.
 */
export const say = (conversation: ConversationId, text: string, field: ConversationId | null) =>
	invoke<MessageId>("say", { conversation, text, field });

/** Writes words that were typed in no field, as those that ask for another try: no draft goes with them. */
export const retry = (conversation: ConversationId, text: string) => invoke<MessageId>("retry", { conversation, text });

/** Removes what is waiting, or what was refused. */
export const dismiss = (asked: Asked) => invoke<void>("dismiss", { asked });

/** What was begun and not sent, kept by the core with the rest of the copy. */
export const drafts = () => invoke<Draft[]>("drafts");

/** `null` is the field that starts a new conversation. An empty text forgets the draft. */
export const setDraft = (conversation: ConversationId | null, text: string) =>
	invoke<void>("set_draft", { conversation, text });

/** The comments on the changes of a conversation that were written and not sent, kept on this device. */
export const comments = (conversation: ConversationId) => invoke<string>("comments", { conversation });

/** An empty text forgets them. */
export const setComments = (conversation: ConversationId, text: string) =>
	invoke<void>("set_comments", { conversation, text });

/**
 * The longest message, in bytes of UTF-8, the longest title, in characters, the largest file, in bytes, and the most
 * files of one message.
 */
export type Limits = { message: number; title: number; file: number; files: number };

export const limits = () => invoke<Limits>("limits");

/** Hands an address to the system's browser or mail program. The core takes only the web and mail. */
export const openLink = (address: string) => invoke<void>("open_link", { address });
