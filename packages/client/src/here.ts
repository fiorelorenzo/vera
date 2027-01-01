/** The computer the app runs on, when a runner comes with the app: connected by a yes, with no code to type. */
import { invoke } from "@tauri-apps/api/core";
import type { Connecting } from "./generated/Connecting";
import type { Here } from "./generated/Here";
import { type Failed, type Stop, watch } from "./watch";

export type { Connecting } from "./generated/Connecting";
export type { Here } from "./generated/Here";

/** `null` where no runner comes with the app, as on a phone. */
export const computerHere = () => invoke<Here | null>("computer_here");

/**
 * Connects this computer, saying where it stands. Once it asks to be let in, the person answers with `approveComputer`
 * or `refuseComputer`. Stopped before that, it is given up.
 */
export const connectComputer = (language: string, on: (now: Connecting) => void, failed: Failed): Stop =>
	watch("connect_computer", { language }, on, failed);
