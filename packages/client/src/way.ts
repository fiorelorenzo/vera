/** Signing in and out, the person's devices and the computers they let in. */
import { invoke } from "@tauri-apps/api/core";
import type { Access } from "./generated/Access";
import type { Account } from "./generated/Account";
import type { Approved } from "./generated/Approved";
import type { ComputerId } from "./generated/ComputerId";
import type { DeviceSession } from "./generated/DeviceSession";
import type { Entrance } from "./generated/Entrance";
import type { Invitation } from "./generated/Invitation";
import type { JoinAsking } from "./generated/JoinAsking";
import type { Owner } from "./generated/Owner";
import type { Passkey } from "./generated/Passkey";
import type { Permissions } from "./generated/Permissions";
import type { Rule } from "./generated/Rule";
import type { RuleId } from "./generated/RuleId";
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
export type { Entrance } from "./generated/Entrance";
export type { Failure } from "./generated/Failure";
export type { Invitation } from "./generated/Invitation";
export type { JoinAsking } from "./generated/JoinAsking";
export type { Owner } from "./generated/Owner";
export type { Passkey } from "./generated/Passkey";
export type { Permissions } from "./generated/Permissions";
export type { SessionId } from "./generated/SessionId";
export type { Standing } from "./generated/Standing";
export type { System } from "./generated/System";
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

/** What the way in shows: what the server offers, and what this device remembers. */
export const entrance = () => invoke<Entrance>("entrance");
/** The invitation whose link was opened here; nothing when there is none. */
export const invitation = () => invoke<Invitation | null>("invitation");
export const acceptInvitation = () => invoke<void>("accept_invitation");
export const forgetInvitation = () => invoke<void>("forget_invitation");
/** The team just joined has been said. */
export const joinedSaid = () => invoke<void>("joined_said");
/** Six numbers by mail, which only this app can type; again, they replace the ones before. */
export const askNumbers = (email: string, language: string) => invoke<void>("ask_numbers", { email, language });
/** The address was wrong: its numbers are waited for no more. */
export const forgetNumbers = () => invoke<void>("forget_numbers");
/** True when the name of somebody new is asked, which then goes with the same numbers. */
export const typeNumbers = (code: string, name: string | null) => invoke<boolean>("type_numbers", { code, name });
/** The name of somebody new whom the outside provider let in. */
export const nameNewcomer = (name: string) => invoke<void>("name_newcomer", { name });
/** Opens the browser at the outside provider, which brings the person straight back. */
export const signInOutside = (shown: Shown) => invoke<void>("sign_in_outside", shown);
/** Opens the browser to get back with a recovery code, for whoever has no mailbox any more. */
export const comeBack = (shown: Shown) => invoke<void>("come_back", shown);
/** Opens the browser to sign in with a fingerprint; called again while waiting, it opens it again. */
export const signIn = (shown: Shown) => invoke<void>("sign_in", shown);
/** Starts Vera's background item again, which closes and opens the app too. Fails where it cannot. */
export const restartVera = () => invoke<void>("restart_vera");
/** Opens the browser to keep a fingerprint on this device. */
export const saveFinger = (shown: Shown) => invoke<void>("save_finger", shown);
export const passkeys = () => invoke<Passkey[]>("passkeys");
export const removePasskey = (id: string) => invoke<void>("remove_passkey", { id });
/** Six numbers to the account's mailbox, before new recovery codes. */
export const askCodes = () => invoke<void>("ask_codes");
export const makeCodes = (code: string) => invoke<string[]>("make_codes", { code });
/** A yes to a new device: it may use passwords and connected accounts. */
export const admitDevice = (device: SessionId) => invoke<void>("admit_device", { device });
export const cancelSignIn = () => invoke<void>("cancel_sign_in");
/** Signs this device out and erases its copy. */
export const signOut = () => invoke<void>("sign_out");

export const account = () => invoke<Account>("account");
/** This device first, then the others. */
export const devices = () => invoke<DeviceSession[]>("devices");
/** What new conversations take. */
export const permissions = () => invoke<Permissions>("permissions");
export const setPermissions = (defaults: Permissions) => invoke<void>("set_permissions", { defaults });
/** The rules of the person that hold now, the newest first. */
export const rules = () => invoke<Rule[]>("rules");
/** Takes a rule back: the act is asked again. */
export const forgetRule = (rule: RuleId) => invoke<void>("forget_rule", { rule });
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
