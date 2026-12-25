// What Vera's settings say of a run's agent, compiled into what `startRun` takes. The settings arrive as plain data (the installation's
// defaults, the project's own values over them, and what the card's type overrides); everything else omp runs with is Vera's and is not
// configurable (`policy.mjs`, `launch.mjs`). A key nobody knows stops the compilation and is named: a setting silently dropped is a run the
// owner believes he configured.
//
//   models    { roles: { default, smol?, slow?, plan?, task?, commit?, advisor? }, byCardType?: { <type>: { <role>: model } } }
//             each model `anthropic/<id>` or `openai/<id>`, with `:level` for a thinking level
//   advisor   { enabled?, cadence?: "turn" | "end", instructions? }: a second model reviewing the run, `models.roles.advisor`
//   limits    { maxCostUsd?, wallClockMin? }
//   settings  further omp settings, nested or dotted, for an administrator: never one Vera sets itself
import { QUIET_SETTINGS } from "./launch.mjs";
import { runSettings } from "./policy.mjs";
import { RunRefused } from "./refused.mjs";

const SHAPE = {
  models: ["roles", "byCardType"],
  advisor: ["enabled", "cadence", "instructions"],
  limits: ["maxCostUsd", "wallClockMin"],
  settings: null,
};
export const ROLES = ["default", "smol", "slow", "plan", "task", "commit", "advisor"];
const CADENCE = { turn: "turn", end: "agent-end" };
/** Each role and limit as a sentence names it. */
const ROLE_NAMES = { default: "the main model", smol: "the model for small jobs", slow: "the model for hard jobs", plan: "the planning model", task: "the subagents' model", commit: "the commit message model", advisor: "the reviewer's model" };
const LIMIT_NAMES = { maxCostUsd: "The most spent on one card", wallClockMin: "The longest a run may last, in minutes," };
export const REVIEWER = "vera-reviewer";
/** The protocols a run's model calls can take, each the provider a model is written under, and where the head's relay takes it. */
export const PROTOCOLS = Object.freeze({ anthropic: "/models/anthropic", openai: "/models/openai/v1" });

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const callable = (model) => typeof model === "string" && Object.keys(PROTOCOLS).some((protocol) => model.startsWith(`${protocol}/`) && model.length > protocol.length + 1);

/** Records merge, anything else is replaced. */
const merge = (under = {}, over = {}) => Object.fromEntries([...Object.entries(under), ...Object.entries(over).map(([key, value]) => [key, isRecord(value) && isRecord(under[key]) ? merge(under[key], value) : value])]);

/** The dotted keys of a nested object; an empty record is a key of its own. */
const leaves = (value, prefix = "") =>
  Object.entries(value).flatMap(([key, entry]) => (isRecord(entry) && Object.keys(entry).length ? leaves(entry, `${prefix}${key}.`) : [`${prefix}${key}`]));

/** Every setting Vera writes itself, whatever a project asks. `tools.approval` is one setting, a record: no tool's entry of it is open. */
const PINNED = [...leaves(merge(QUIET_SETTINGS, runSettings({ models: {} }))), "tools.approval"];
/** The pinned setting `key` is, is part of, or holds. */
const pinnedBy = (key) => PINNED.find((pinned) => key === pinned || key.startsWith(`${pinned}.`) || pinned.startsWith(`${key}.`));

function problemsOf(agent) {
  const problems = [];
  const no = (difference, sentence) => problems.push([difference, sentence]);
  const unknown = (object, keys, at) => {
    for (const key of Object.keys(object)) if (!keys.includes(key)) no(`${at}${key} is not a setting of a run`, `A run has no setting called "${key}".`);
  };
  /** `value` as a block of settings; anything else that is there is refused and read as empty. */
  const block = (value, at) => {
    if (value === undefined || isRecord(value)) return value ?? {};
    no(`${at} is ${JSON.stringify(value)}, not a block of settings`, `"${at}" has to hold settings by name, not ${value === null ? "nothing" : "a single value"}.`);
    return {};
  };
  unknown(agent, Object.keys(SHAPE), "");
  for (const [section, keys] of Object.entries(SHAPE)) {
    const value = block(agent[section], section);
    if (keys) unknown(value, keys, `${section}.`);
  }
  const models = isRecord(agent.models) ? agent.models : {};
  const roles = block(models.roles, "models.roles");
  const byCardType = block(models.byCardType, "models.byCardType");
  for (const [at, set] of [["models.roles", roles], ...Object.entries(byCardType).map(([type, set]) => [`models.byCardType.${type}`, block(set, `models.byCardType.${type}`)])]) {
    for (const [role, model] of Object.entries(set)) {
      if (!ROLES.includes(role)) no(`${at}.${role} is not a role`, `A run has no role called "${role}" to give a model to.`);
      else if (!callable(model)) no(`${at}.${role} is ${JSON.stringify(model)}, not anthropic/<id> or openai/<id>`, `Write ${ROLE_NAMES[role]} as anthropic/<id> or openai/<id>, for example anthropic/claude-sonnet-5.`);
    }
  }
  const { cadence, enabled, instructions } = isRecord(agent.advisor) ? agent.advisor : {};
  if (enabled !== undefined && typeof enabled !== "boolean") no(`advisor.enabled is ${JSON.stringify(enabled)}, not a boolean`, "The reviewer is either on or off.");
  if (instructions !== undefined && typeof instructions !== "string") no(`advisor.instructions is ${JSON.stringify(instructions)}, not a string`, "The reviewer's instructions have to be text.");
  if (cadence !== undefined && !(cadence in CADENCE)) no(`advisor.cadence is ${JSON.stringify(cadence)}, not ${Object.keys(CADENCE).join(" or ")}`, "The reviewer reads either every turn or the end of the run.");
  for (const [key, value] of Object.entries(isRecord(agent.limits) ? agent.limits : {})) if (!(typeof value === "number" && value > 0)) no(`limits.${key} is ${JSON.stringify(value)}, not a positive number`, `${LIMIT_NAMES[key] ?? `The limit "${key}"`} has to be a number above zero.`);
  for (const key of leaves(isRecord(agent.settings) ? agent.settings : {})) if (pinnedBy(key)) no(`${key} is set by Vera and cannot be changed`, `Vera sets "${key}" itself, so it cannot be changed here.`);
  return problems;
}

/** A layer's settings as the nested overlay omp reads: a dotted name of a setting is split, what it is set to stays as written (a record's keys hold dots of their own). */
const nested = (settings) =>
  Object.entries(settings ?? {}).reduce((out, [key, value]) => merge(out, key.split(".").reduceRight((inner, part) => ({ [part]: inner }), value)), {});

/**
 * `{ models, reviewers, advisorModel, settings, maxCostUsd, wallClockMs }` for `startRun`.
 *
 * @param {{ defaults?: object, project?: object, cardType?: string }} from
 * @throws {RunRefused} naming each key that is unknown, wrong or Vera's own.
 */
export function compileRun({ defaults = {}, project = {}, cardType }) {
  // Each layer's names are split before they meet, so a dotted name in one and a nested one in the other are the same setting.
  const agent = merge({ ...defaults, settings: nested(defaults.settings) }, { ...project, settings: nested(project.settings) });
  const problems = problemsOf(agent);
  const models = { ...agent.models?.roles, ...agent.models?.byCardType?.[cardType] };
  if (!models.default) problems.push(["models.roles.default is not set", "Choose the main model of the runs."]);
  const { advisor: advisorModel, ...roles } = models;
  const reviewing = agent.advisor?.enabled === true;
  // omp picks the strongest model it can for a reviewer nobody named.
  if (reviewing && !advisorModel) problems.push(["models.roles.advisor is not set, and the advisor is on", "Choose the reviewer's model, or turn the reviewer off."]);
  if (problems.length) throw new RunRefused(problems.map(([difference]) => difference), problems.map(([, sentence]) => sentence));
  const { maxCostUsd, wallClockMin } = agent.limits ?? {};
  return {
    models: roles,
    reviewers: reviewing ? [{ name: REVIEWER, instructions: agent.advisor.instructions ?? "", reviewMode: CADENCE[agent.advisor.cadence ?? "end"] }] : [],
    advisorModel: reviewing ? advisorModel : undefined,
    settings: agent.settings,
    maxCostUsd,
    wallClockMs: wallClockMin === undefined ? undefined : wallClockMin * 60_000,
  };
}
