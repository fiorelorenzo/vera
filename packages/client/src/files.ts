/** Files: attached in a field, sent with its words, seen again, saved, opened and dragged out. */
import { invoke } from "@tauri-apps/api/core";
import type { ConversationId } from "./generated/ConversationId";
import type { FileId } from "./generated/FileId";
import type { FileRef } from "./generated/FileRef";

export type { FileId } from "./generated/FileId";
export type { FileRef } from "./generated/FileRef";
export type { Media } from "./generated/Media";

/**
 * Puts a file in the field of a conversation, `null` for the one that starts a new one. It is kept sealed on the device
 * and leaves with the next words written there. The name and what it is are the core's to say.
 */
export const attachFile = (field: ConversationId | null, name: string, content: Uint8Array) =>
	invoke<FileRef>("attach_file", content, {
		headers: { name: encodeURIComponent(name), ...(field ? { field } : {}) },
	});

/** Takes a file out of its field. */
export const detachFile = (file: FileId) => invoke<void>("detach_file", { file });

export const moveFiles = (from: ConversationId | null, to: ConversationId | null) =>
	invoke<void>("move_files", { from, to });

/** Puts the files of a message that came back into a field again, as new ones. */
export const refillFiles = (field: ConversationId | null, conversation: ConversationId, files: FileRef[]) =>
	invoke<FileRef[]>("refill_files", { field, conversation, files });

/** The bytes of a file, from the device or from the server. `conversation` is `null` for one not sent from a new field. */
export const fileContent = (conversation: ConversationId | null, file: FileRef) =>
	invoke<ArrayBuffer>("file_content", { conversation, file });

/** Writes a copy in the person's downloads, beside what is there, and gives its name. */
export const saveFile = (conversation: ConversationId, file: FileRef) =>
	invoke<string>("save_file", { conversation, file });

/** Shows a saved file in its folder. */
export const showFile = (file: FileId) => invoke<void>("show_file", { file });

/** Opens a PDF with the system's program for it. */
export const openFile = (conversation: ConversationId, file: FileRef) =>
	invoke<void>("open_file", { conversation, file });

/** Starts the system's drag of a file out of the window, while the pointer is still down. */
export const dragFile = (conversation: ConversationId, file: FileRef) =>
	invoke<void>("drag_file", { conversation, file });
