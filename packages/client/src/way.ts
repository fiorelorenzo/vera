/** Signing in and out, the person's devices and the computers they let in. */
import { invoke } from "@tauri-apps/api/core";
import type { Access } from "./generated/Access";
import type { Account } from "./generated/Account";
import type { Approved } from "./generated/Approved";
import type { ComputerId } from "./generated/ComputerId";
import type { DeviceSession } from "./generated/DeviceSession";
import type { JoinAsking } from "./generated/JoinAsking";
import type { SessionId } from "./generated/SessionId";
import type { SignedOut } from "./generated/SignedOut";
import { type Failed, type Stop, watch } from "./watch";

export type { Access } from "./generated/Access";
export type { AccessNote } from "./generated/AccessNote";
export type { Account } from "./generated/Account";
export type { Approved } from "./generated/Approved";
export type { ComputerId } from "./generated/ComputerId";
export type { DeviceKind } from "./generated/DeviceKind";
export type { DeviceSession } from "./generated/DeviceSession";
export type { Failure } from "./generated/Failure";
export type { JoinAsking } from "./generated/JoinAsking";
export type { LetIn } from "./generated/LetIn";
export type { SessionId } from "./generated/SessionId";
export type { SignedOut } from "./generated/SignedOut";

/** The language and theme the app is shown in, which the pages of the server take too. */
export type Shown = { language: string; theme: "light" | "dark" };

/** Whether somebody is signed in on this device, now and after every change. */
export const watchAccess = (on: (access: Access) => void, failed: Failed): Stop =>
	watch("watch_access", {}, on, failed);

/** Opens the system's browser to sign in; called again while waiting, it opens it again. */
export const signIn = (shown: Shown) => invoke<void>("sign_in", shown);
export const cancelSignIn = () => invoke<void>("cancel_sign_in");
/** Signs this device out and erases its copy. */
export const signOut = () => invoke<void>("sign_out");

export const account = () => invoke<Account>("account");
/** This device first, then the others. */
export const devices = () => invoke<DeviceSession[]>("devices");
export const signOutDevice = (device: SessionId) => invoke<SignedOut>("sign_out_device", { device });
export const signOutOthers = () => invoke<SignedOut>("sign_out_others");
export const removeComputer = (computer: ComputerId) => invoke<void>("remove_computer", { computer });
/** The computer that shows this code, for the person to see before letting it in. */
export const lookComputer = (code: string) => invoke<JoinAsking>("look_computer", { code });
export const approveComputer = (request: string) => invoke<Approved>("approve_computer", { request });
/** Opens in the browser the server's page of the ways of signing in. */
export const openWays = (shown: Shown) => invoke<void>("open_ways", shown);
