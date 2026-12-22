/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The model of a job made inside a person's turn (the text writer, the second read): its setting, rendered by the host as
 * `{ model, ranked }` (the job's model and every listed model, strongest first), and which of those a person may have run for them.
 */
const { resolveRef, refOfAgent, mayPick } = require('~/server/services/tenantModel');
const { fetchChoices } = require('~/server/services/tenantChoices');
const { planServes } = require('~/server/services/tenantDelegatedModel');

/** The setting in the environment variable `name`, or null when the tenant names no model for the job. */
function jobSetting(name) {
  try {
    const parsed = JSON.parse(process.env[name] || 'null');
    return typeof parsed?.model === 'string' && parsed.model !== ''
      ? { model: parsed.model, ranked: Array.isArray(parsed.ranked) ? parsed.ranked : [] }
      : null;
  } catch {
    return null;
  }
}

/** The reference of the model an agent runs on; `endpoint` outlives `provider`, which a run overwrites with the wire protocol. */
const refOfRun = (agent) =>
  refOfAgent({
    provider: agent?.endpoint ?? agent?.provider,
    model: agent?.model_parameters?.model ?? agent?.model,
  });

/**
 * Whether `user` may have a reference run for them in a turn of `voice`: a model their grants hold, or the voice's own (a
 * conversation's or a project's choice aside), which needs no grant; on a plan, one an account of theirs serves. The grants are
 * asked once, and only for a reference that needs them; grants that cannot be read hold nothing.
 * @returns {(ref: string) => Promise<boolean>}
 */
function usableBy(user, voice) {
  const origin = voice?.modelOverrideOrigin;
  const own = origin == null ? refOfRun(voice) : refOfAgent(origin);
  let groups;
  return async (ref) => {
    const target = resolveRef(ref);
    if (target == null) {
      return false;
    }
    if (ref !== own) {
      groups ??= (await fetchChoices(user)) ?? [];
      if (!(await mayPick(user, ref, groups))) {
        return false;
      }
    }
    return target.providerKind !== 'subscription' || planServes(user, target);
  };
}

/**
 * The references to try for a job in a turn of `voice`, in order: the job's own, the installation's choice, then the listed models of
 * the chat's provider, strongest first. A person who may not have the job's model never has their words sent to a provider their
 * chat does not already use.
 */
function candidatesFor(voice, setting) {
  const chat = resolveRef(refOfRun(voice))?.providerId;
  return new Set([
    setting.model,
    ...setting.ranked.filter((ref) => resolveRef(ref)?.providerId === chat),
  ]);
}

module.exports = { candidatesFor, jobSetting, refOfRun, usableBy };
