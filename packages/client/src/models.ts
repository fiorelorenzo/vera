/** The accounts of the person's models: the providers, the accounts, a team's plan and the sign-ins under way. */
import { invoke } from "@tauri-apps/api/core";
import type { ModelAccount } from "./generated/ModelAccount";
import type { ModelProvider } from "./generated/ModelProvider";
import type { ModelUsage } from "./generated/ModelUsage";
import type { SigningIn } from "./generated/SigningIn";
import type { SignInTyped } from "./generated/SignInTyped";
import type { SpaceId } from "./generated/SpaceId";
import type { Started } from "./generated/Started";
import { type Failed, type Stop, watch } from "./watch";

export type { ModelAccount } from "./generated/ModelAccount";
export type { ModelAccountState } from "./generated/ModelAccountState";
export type { ModelLimit } from "./generated/ModelLimit";
export type { ModelProvider } from "./generated/ModelProvider";
export type { ModelSignIn } from "./generated/ModelSignIn";
export type { ModelUsage } from "./generated/ModelUsage";
export type { ModelWay } from "./generated/ModelWay";
export type { SigningIn } from "./generated/SigningIn";
export type { SignInKind } from "./generated/SignInKind";
export type { SignInTyped } from "./generated/SignInTyped";
export type { Started } from "./generated/Started";

export const modelProviders = () => invoke<ModelProvider[]>("model_providers");
export const modelAccounts = () => invoke<ModelAccount[]>("model_accounts");
/** What the plan of an account has left, where its provider says so: it can take a while. */
export const modelUsage = (id: string) => invoke<ModelUsage>("model_usage", { id });
/** `null` takes the name away. */
export const nameModelAccount = (id: string, label: string | null) =>
	invoke<void>("name_model_account", { id, label });
export const removeModelAccount = (id: string) => invoke<void>("remove_model_account", { id });
/** The teams where the person said yes to their own plan. */
export const teamPlans = () => invoke<SpaceId[]>("team_plans");
export const setTeamPlan = (space: SpaceId, yes: boolean) => invoke<void>("set_team_plan", { space, yes });

/** The sign-ins under way, and the ones that ended and were not dismissed, now and after every change. */
export const watchModelSignIns = (on: (signIns: SigningIn[]) => void, failed: Failed): Stop =>
	watch("watch_model_sign_ins", {}, on, failed);
/** Follows again the ones the server still has open, as after the app was closed. */
export const resumeModelSignIns = () => invoke<void>("resume_model_sign_ins");
export const startModelSignIn = (way: string, replaces: string | null, acceptRisk: boolean) =>
	invoke<Started>("start_model_sign_in", { way, replaces, acceptRisk });
/** What the person typed: it can be a key, and is not kept by the page once given. */
export const tellModelSignIn = (id: string, typed: SignInTyped) => invoke<void>("tell_model_sign_in", { id, typed });
export const cancelModelSignIn = (id: string) => invoke<void>("cancel_model_sign_in", { id });
/** Stops showing one that ended. */
export const forgetModelSignIn = (id: string) => invoke<void>("forget_model_sign_in", { id });
