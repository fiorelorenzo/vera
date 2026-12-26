import { humanizeModelId } from 'librechat-data-provider';
import type { TModelChoiceGroup } from 'librechat-data-provider';

/** One pickable model with the group (account, plan or key) it is listed under, flattened for lookups. */
export type ModelChoice = {
  id: string;
  label: string;
  /** `<provider id>/<model id>` for a key, `<provider id>/<model id>#<account id>` for a plan account: what the routes store. */
  ref: string;
  /** The LibreChat endpoint name an agent's `provider` carries. */
  endpoint: string;
  /** The names of the person's other accounts holding the same model, when their automatic switch is on. */
  alsoOn?: string[];
  groupId: string;
  /** The group's heading: the account's name, else its address, or the key's name. */
  groupLabel: string;
  /** The plan account the model is listed under; absent for a key. */
  accountId?: string;
  providerId: string;
  providerKind: string;
  /** The plan a `subscription` provider spends (`claude` or `codex`); absent for every other kind. */
  providerService?: string;
};

/** One group of the picker: an account, a plan or a key, with the models the person may use on it. */
export type ModelGroup = {
  id: string;
  providerId: string;
  /** What the heading reads: the account's name, else its address, or the key's name. */
  label: string;
  name: string | null;
  detail: string | null;
  kind: string;
  service?: string;
  accountId?: string;
  /** The person's own API key pays for these models. */
  own?: boolean;
  models: ModelChoice[];
};

/** Which level of the resolution the model in use comes from: conversation, then project, then voice. */
export type ModelSource = 'conversation' | 'project' | 'voice';

export type ModelInUse = {
  source: ModelSource;
  /**
   * The ref in use: a stored override as it was stored (with `#<account id>` when the person picked an account), the voice's model as
   * `<provider id>/<model id>`, or null when the voice's own model is not among the choices.
   */
  ref: string | null;
  label: string;
  /** The account the ref names, when it is one the person is offered; null otherwise (a key, an old ref, an account no longer offered). */
  account: string | null;
};

/**
 * A model's name without its brand, for where the provider's logo already says it: 'Claude Opus 5.6' reads 'Opus 5.6'. The first
 * word goes only when what is left is a family and its version, so 'Gemini 3 Pro', 'GPT-5.5' and 'Mistral Large' stay whole.
 */
export const shortModelName = (label: string): string => {
  const rest = label.replace(/^\p{L}+\s+(?=\p{L})/u, '');
  return /\d/.test(rest) ? rest : label;
};

/** The ref without its account: `<provider id>/<model id>`. */
export const baseRefOf = (ref: string): string => {
  const hash = ref.indexOf('#');
  return hash === -1 ? ref : ref.slice(0, hash);
};

const hasAccount = (ref: string): boolean => ref.includes('#');

/** The groups with their models as the picker draws them (a group without a model is not drawn), in the server's order. */
export const groupsOf = (groups: TModelChoiceGroup[] | undefined): ModelGroup[] =>
  (groups ?? [])
    .map((group) => ({
      id: group.id,
      providerId: group.providerId,
      label: group.label,
      name: group.name ?? null,
      detail: group.detail ?? null,
      kind: group.kind,
      service: group.service,
      accountId: group.accountId,
      ...(group.own === true ? { own: true } : {}),
      models: group.models.map((model) => ({
        ...model,
        groupId: group.id,
        groupLabel: group.label,
        accountId: group.accountId,
        providerId: group.providerId,
        providerKind: group.kind,
        providerService: group.service,
      })),
    }))
    .filter((group) => group.models.length > 0);

/** The choice a ref names: the row with that exact ref, else the first row holding the same model (its base ref). */
export const findChoice = (
  choices: ModelChoice[],
  ref: string | null | undefined,
): ModelChoice | undefined => {
  if (!ref) {
    return undefined;
  }
  const base = baseRefOf(ref);
  return (
    choices.find((choice) => choice.ref === ref) ??
    choices.find((choice) => baseRefOf(choice.ref) === base)
  );
};

/**
 * The ref of the one row to mark as selected: the row whose ref equals the stored one; for a stored ref without an account (an old
 * one), the row only when exactly one group holds that model; otherwise none (the chip still names the model by its label).
 */
export const selectedRefOf = (
  choices: ModelChoice[],
  ref: string | null | undefined,
): string | null => {
  if (!ref) {
    return null;
  }
  if (choices.some((choice) => choice.ref === ref)) {
    return ref;
  }
  if (hasAccount(ref)) {
    return null;
  }
  const holders = choices.filter((choice) => baseRefOf(choice.ref) === ref);
  return holders.length === 1 ? holders[0].ref : null;
};

/** A ref the person's role no longer lists (or that the head does not know) is still named, by a readable name derived from its model id. */
export const labelForRef = (choices: ModelChoice[], ref: string): string =>
  findChoice(choices, ref)?.label ?? humanizeModelId(baseRefOf(ref).slice(ref.indexOf('/') + 1));

/**
 * The model of the voice's agent, labelled from the choices when it is one of them, else from the catalog's labels (a voice runs on
 * a model the person's role does not list, and it still reads by its name), and only then by a name derived from its id.
 * The ref is the base ref: the voice runs on no particular account of the person.
 */
export const resolveVoiceModel = (
  choices: ModelChoice[],
  agent: { provider?: string | null; model?: string | null } | null | undefined,
  labels?: Record<string, Record<string, string>>,
): { ref: string | null; label: string } | null => {
  const model = agent?.model;
  if (!model) {
    return null;
  }
  const match = choices.find(
    (choice) => choice.endpoint === (agent?.provider ?? '') && choice.id === model,
  );
  if (match) {
    return { ref: baseRefOf(match.ref), label: match.label };
  }
  const provider = agent?.provider ?? '';
  const named =
    labels != null && Object.hasOwn(labels, provider) && Object.hasOwn(labels[provider], model)
      ? labels[provider][model]
      : null;
  return { ref: null, label: named ?? humanizeModelId(model) };
};

/**
 * The model the voice will answer this chat with, as `tenantModel.voiceModelFor` picks it: the one Vera picked for the chat (`kept`)
 * while the person may still use it (`kept`, or the one they chose for the voice), else the one the voice answers them with
 * (`resolved`, `voiceModels`, said of a voice on a plan),
 * else the voice's own.
 */
export const answeringModel = ({
  choices,
  agent,
  labels,
  kept,
  resolved,
}: {
  choices: ModelChoice[];
  agent: { provider?: string | null; model?: string | null } | null | undefined;
  labels?: Record<string, Record<string, string>>;
  kept?: string | null;
  resolved?: string | null;
}): { ref: string | null; label: string } | null => {
  const theirs = findChoice(choices, kept) ?? findChoice(choices, resolved);
  return theirs != null
    ? { ref: baseRefOf(theirs.ref), label: theirs.label }
    : resolveVoiceModel(choices, agent, labels);
};

const accountOf = (choices: ModelChoice[], ref: string): string | null => {
  const exact = choices.find((choice) => choice.ref === ref);
  return exact?.accountId != null ? exact.groupLabel : null;
};

/** The server's resolution: the conversation's override, else the project's, else the voice's. */
export const resolveModelInUse = ({
  choices,
  conversationRef,
  projectRef,
  voice,
}: {
  choices: ModelChoice[];
  conversationRef?: string | null;
  projectRef?: string | null;
  voice: { ref: string | null; label: string } | null;
}): ModelInUse | null => {
  if (conversationRef) {
    return {
      source: 'conversation',
      ref: conversationRef,
      label: labelForRef(choices, conversationRef),
      account: accountOf(choices, conversationRef),
    };
  }
  if (projectRef) {
    return {
      source: 'project',
      ref: projectRef,
      label: labelForRef(choices, projectRef),
      account: accountOf(choices, projectRef),
    };
  }
  return voice ? { source: 'voice', ref: voice.ref, label: voice.label, account: null } : null;
};

/**
 * The plan whose account the model in use needs and the person has none that holds it: the model (by its base ref, `#<account>`
 * ignored) is a `subscription` model that no offered group holds. The plan is read off the groups (a group of the same provider, or one
 * whose models run on the voice's endpoint); when it cannot be derived nothing is said.
 */
export const missingPlan = ({
  groups,
  choices,
  ref,
  agent,
}: {
  groups: TModelChoiceGroup[] | undefined;
  choices: ModelChoice[];
  ref: string | null | undefined;
  /** The voice's agent, to name a model that is not among the choices at all. */
  agent?: { provider?: string | null; model?: string | null } | null;
}): string | null => {
  const subscriptions = (groups ?? []).filter((group) => group.kind === 'subscription');
  if (ref) {
    const base = baseRefOf(ref);
    if (choices.some((choice) => baseRefOf(choice.ref) === base)) {
      return null;
    }
    const providerId = base.slice(0, base.indexOf('/'));
    return subscriptions.find((group) => group.providerId === providerId)?.service ?? null;
  }
  const provider = agent?.provider;
  if (!provider || !agent?.model) {
    return null;
  }
  return (
    subscriptions.find((group) => group.models.some((model) => model.endpoint === provider))
      ?.service ?? null
  );
};
