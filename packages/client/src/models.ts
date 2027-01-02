/** The accounts of the person's models: the providers, the accounts, a team's plan and the sign-ins under way. */
import { invoke } from "@tauri-apps/api/core";
import type { AgentId } from "./generated/AgentId";
import type { ConversationId } from "./generated/ConversationId";
import type { ModelAccount } from "./generated/ModelAccount";
import type { ModelChoice } from "./generated/ModelChoice";
import type { ModelChoices } from "./generated/ModelChoices";
import type { ModelProvider } from "./generated/ModelProvider";
import type { ModelUsage } from "./generated/ModelUsage";
import type { SignInTyped } from "./generated/SignInTyped";
import type { SigningIn } from "./generated/SigningIn";
import type { SpaceId } from "./generated/SpaceId";
import type { Started } from "./generated/Started";
import { type Failed, type Stop, watch } from "./watch";

export type { ModelAccount } from "./generated/ModelAccount";
export type { ModelAccountState } from "./generated/ModelAccountState";
export type { ModelChoice } from "./generated/ModelChoice";
export type { ModelChoices } from "./generated/ModelChoices";
export type { ModelKind } from "./generated/ModelKind";
export type { ModelLimit } from "./generated/ModelLimit";
export type { ModelPick } from "./generated/ModelPick";
export type { ModelProfile } from "./generated/ModelProfile";
export type { ModelProvider } from "./generated/ModelProvider";
export type { ModelRow } from "./generated/ModelRow";
export type { ModelShown } from "./generated/ModelShown";
export type { ModelSignIn } from "./generated/ModelSignIn";
export type { ModelState } from "./generated/ModelState";
export type { ModelUsage } from "./generated/ModelUsage";
export type { ModelWay } from "./generated/ModelWay";
export type { SignInKind } from "./generated/SignInKind";
export type { SignInTyped } from "./generated/SignInTyped";
export type { SigningIn } from "./generated/SigningIn";
export type { Started } from "./generated/Started";

export const modelProviders = () => invoke<ModelProvider[]>("model_providers");
export const modelAccounts = () => invoke<ModelAccount[]>("model_accounts");
/** What the plan of an account has left, where its provider says so: it can take a while. */
export const modelUsage = (id: string) => invoke<ModelUsage>("model_usage", { id });
/** `null` takes the name away. */
export const nameModelAccount = (id: string, label: string | null) => invoke<void>("name_model_account", { id, label });
export const removeModelAccount = (id: string) => invoke<void>("remove_model_account", { id });
/** The teams where the person said yes to their own plan. */
export const teamPlans = () => invoke<SpaceId[]>("team_plans");
export const setTeamPlan = (space: SpaceId, yes: boolean) => invoke<void>("set_team_plan", { space, yes });

/** Which models do each kind of work: the person's, or one agent's. */
export const modelChoices = (agent: AgentId | null) => invoke<ModelChoices>("model_choices", { agent });
export const setModelChoice = (agent: AgentId | null, choice: ModelChoice) =>
	invoke<ModelChoices>("set_model_choice", { agent, choice });
/** Whether the chains go on with what is paid by use when the plans cannot. */
export const setPaidGoesOn = (on: boolean) => invoke<ModelChoices>("set_paid_goes_on", { on });
/** A job that waits for its plan goes on with what is paid by use: this one, or from now on every one. */
export const goOnJob = (conversation: ConversationId, always: boolean) =>
	invoke<void>("go_on_job", { conversation, always });
/** The yes of one job, taken back. */
export const stopPaying = (conversation: ConversationId) => invoke<void>("stop_paying", { conversation });
/** The agent takes the person's own choice again. */
export const forgetModelChoice = (agent: AgentId) => invoke<void>("forget_model_choice", { agent });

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
