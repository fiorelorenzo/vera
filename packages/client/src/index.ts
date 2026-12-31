/** The door between the interface and the Rust core. No other package knows that the core is reached through Tauri. */
import { invoke } from "@tauri-apps/api/core";
import type { About } from "./generated/About";

export type { About } from "./generated/About";
export type { AccountId } from "./generated/AccountId";
export type { AgentId } from "./generated/AgentId";
export type { Author } from "./generated/Author";
export type { ConversationId } from "./generated/ConversationId";
export type { Ending } from "./generated/Ending";
export type { Message } from "./generated/Message";
export type { MessageId } from "./generated/MessageId";
export type { State } from "./generated/State";

export const about = () => invoke<About>("about");
