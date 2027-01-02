/** Signing in and out, the person's devices and the computers they let in. */
import { invoke } from "@tauri-apps/api/core";
import type { Access } from "./generated/Access";
import type { Account } from "./generated/Account";
import type { Approved } from "./generated/Approved";
import type { ComputerId } from "./generated/ComputerId";
import type { DeviceSession } from "./generated/DeviceSession";
import type { JoinAsking } from "./generated/JoinAsking";
import type { Owner } from "./generated/Owner";
import type { PermissionSettings } from "./generated/PermissionSettings";
import type { Permissions } from "./generated/Permissions";
import type { SessionId } from "./generated/SessionId";
import type { Standing } from "./generated/Standing";
import type { Todo } from "./generated/Todo";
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
export type { Owner } from "./generated/Owner";
export type { PermissionSettings } from "./generated/PermissionSettings";
export type { Permissions } from "./generated/Permissions";
export type { SessionId } from "./generated/SessionId";
export type { Standing } from "./generated/Standing";
export type { Todo } from "./generated/Todo";
export type { Unfinished } from "./generated/Unfinished";

/** The language and theme the app is shown in, which the pages of the server take too. */
export type Shown = { language: string; theme: "light" | "dark" };

/** Whether somebody is signed in on this device, now and after every change. */
export const watchAccess = (on: (access: Access) => void, failed: Failed): Stop =>
	watch("watch_access", {}, on, failed);

/** Whether the person is let in on this device with no account, as on the machine their server runs on. */
export const owner = () => invoke<Owner>("owner");
/** Lets them in so, with `name` the first time. */
export const enterAsOwner = (name: string | null, language: string) =>
	invoke<void>("enter_as_owner", { name, language });

/** Opens the system's browser to sign in; called again while waiting, it opens it again. */
export const signIn = (shown: Shown) => invoke<void>("sign_in", shown);
export const cancelSignIn = () => invoke<void>("cancel_sign_in");
/** Signs this device out and erases its copy. */
export const signOut = () => invoke<void>("sign_out");

export const account = () => invoke<Account>("account");
/** "It was not me", to a request to come back into the account by mail. */
export const stopWayBack = () => invoke<void>("stop_way_back");
/** This device first, then the others. */
export const devices = () => invoke<DeviceSession[]>("devices");
/** What new conversations take, and the models that can decide in auto. */
export const permissions = () => invoke<PermissionSettings>("permissions");
export const setPermissions = (defaults: Permissions) => invoke<void>("set_permissions", { defaults });
/** What was asked about devices and computers and is not done yet, now and after every change. */
export const watchStanding = (on: (standing: Standing) => void, failed: Failed): Stop =>
	watch("watch_standing", {}, on, failed);
/** These resolve once the server answered, true when it did it; what was not done is in the standing, with why. */
export const signOutDevice = (device: SessionId, name: string) => invoke<boolean>("sign_out_device", { device, name });
export const signOutOthers = (devices: SessionId[]) => invoke<boolean>("sign_out_others", { devices });
export const removeComputer = (computer: ComputerId, name: string) =>
	invoke<boolean>("remove_computer", { computer, name });
/** Takes back a folder one of the person's computers shares: what runs there stops. */
export const unshareFolder = (computer: ComputerId, folder: string) =>
	invoke<void>("unshare_folder", { computer, folder });
/** Lets it be: a computer is kept, what failed is not tried again. */
export const giveUp = (todo: Todo) => invoke<void>("give_up", { todo });
/** Erases the copies kept for other accounts, words that never left included. */
/** False when something could not go now: it goes at the next start. */
export const eraseKept = () => invoke<boolean>("erase_kept");
/** The computer that shows this code, for the person to see before letting it in. */
export const lookComputer = (code: string) => invoke<JoinAsking>("look_computer", { code });
export const approveComputer = (request: string) => invoke<Approved>("approve_computer", { request });
/** Says no to the computer that asks: it is told at once. */
export const refuseComputer = (request: string) => invoke<void>("refuse_computer", { request });
/** Opens in the browser the server's page of the ways of signing in. */
export const openWays = (shown: Shown) => invoke<void>("open_ways", shown);
