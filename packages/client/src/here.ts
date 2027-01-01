/** The computer the app runs on, when a runner comes with the app: connected by a yes, with no code to type. */
import { invoke } from "@tauri-apps/api/core";
import type { Connecting } from "./generated/Connecting";
import type { FolderLook } from "./generated/FolderLook";
import type { Here } from "./generated/Here";
import type { LocalComputer } from "./generated/LocalComputer";
import type { Upkeep } from "./generated/Upkeep";
import { type Failed, type Stop, watch } from "./watch";

export type { Connecting } from "./generated/Connecting";
export type { FolderLook } from "./generated/FolderLook";
export type { Here } from "./generated/Here";
export type { LocalComputer } from "./generated/LocalComputer";
export type { Upkeep } from "./generated/Upkeep";

/** `null` where no runner comes with the app, as on a phone. */
export const computerHere = () => invoke<Here | null>("computer_here");

/**
 * Connects this computer, saying where it stands. Once it asks to be let in, the person answers with `approveComputer`
 * or `refuseComputer`. Stopped before that, it is given up.
 */
export const connectComputer = (language: string, on: (now: Connecting) => void, failed: Failed): Stop =>
	watch("connect_computer", { language }, on, failed);

/** This computer and the folders it shares. `null` where it runs no agents or is not connected. */
export const computerLocal = () => invoke<LocalComputer | null>("computer_local");

/**
 * The system's picker of a folder, on this computer. What sharing the chosen one would mean, `null` when none was
 * chosen; rejects with why it cannot be shared, in `language`.
 */
export const pickFolder = (language: string) => invoke<FolderLook | null>("pick_folder", { language });

/** The person's yes to the folder just picked, which jobs may then work in. */
export const shareFolder = (language: string) => invoke<void>("share_folder", { language });

/** What is wrong with the install of everything on this computer: nothing where there is none. Not on a phone. */
export const upkeep = () => invoke<Upkeep>("upkeep");
