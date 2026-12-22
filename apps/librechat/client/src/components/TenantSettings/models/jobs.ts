import { currentValue, pathKey } from '../ops';
import type { Staged } from '../ops';
import type { Account, AccountsAnswer } from '../accounts/types';
import type { ModelJob, Path } from '../types';
import { isService } from './kinds';
import type { Service } from './kinds';
import { modelGroups, providersOf, splitRef } from './ops';
import type { ModelGroup } from './ops';
import { accountsOfService } from './services';

/**
 * The rows of the one table of jobs, worked out from the list the Settings service answers (`state.modelJobs`,
 * `src/providers/model-jobs.mjs`) and the edits waiting to be saved. Nothing here knows a job by name: what a row is called, which models it
 * takes and who pays for it are the entry's own fields. No React, so each rule is unit tested.
 */

type Config = Record<string, any>;

/** The captions of the table, in order. */
export const JOB_GROUPS = ['answer', 'behind', 'alone'] as const;

/**
 * Who pays for a job's calls:
 * - `off`: its feature is off, or no listed model can do it;
 * - `person`: the person whose chat it is;
 * - `key`: the model's provider's own key;
 * - `accounts`: the plan accounts given to the job's service;
 * - `no_account`: a model on a plan and no account given: it stops until one is;
 * - `unknown`: accounts not read yet, the proxy is not up, or the caller cannot see who holds what.
 */
export type Payer =
  | { kind: 'off' }
  | { kind: 'person' }
  | { kind: 'key'; provider: string }
  | { kind: 'accounts'; plan: Service; accounts: Account[] }
  | { kind: 'no_account'; plan: Service }
  | { kind: 'unknown'; plan: Service };

export type JobRow = {
  job: ModelJob;
  /** The model the file, or an edit waiting to be saved, chooses. */
  chosen: string | undefined;
  /** What it runs on while none is chosen: the job it follows, else Vera's default; null when no listed model can do it. */
  fallback: string | null;
  /** The job it follows chooses the model it takes while it has none of its own. */
  follows: string | undefined;
  /** An edit of its model waits to be saved. */
  staged: boolean;
  /** The models it may be given. */
  candidates: ModelGroup[];
  payer: Payer;
  /** How long it thinks, where the model it runs on has such a setting; `value` undefined is the model's default. */
  effort: { path: Path; value: string | undefined; staged: boolean } | undefined;
};

const chosenOf = (config: Config, staged: Staged, job: ModelJob): string | undefined => {
  const value = currentValue(config, staged, job.path);
  return typeof value === 'string' && value !== '' ? value : undefined;
};

function effortOf(
  config: Config,
  staged: Staged,
  job: ModelJob,
  running: string | undefined,
): JobRow['effort'] {
  const { effort } = job;
  if (effort === undefined || running === undefined || !effort.models.includes(running)) {
    return undefined;
  }
  const value = currentValue(config, staged, effort.path);
  /** Where unset means the voice's own effort, `normal` is a choice of its own and is kept. */
  const unset = job.follows === 'voice' ? '' : 'normal';
  return {
    path: effort.path,
    value: typeof value === 'string' && value !== unset && value !== '' ? value : undefined,
    staged: Object.hasOwn(staged.edits, pathKey(effort.path)),
  };
}

/** Who pays while the job runs on `ref`; undefined means the model of the conversation itself. */
function payerOf(
  config: Config,
  job: ModelJob,
  ref: string | null | undefined,
  accounts: AccountsAnswer | undefined,
): Payer {
  if (job.inactive !== undefined || ref === null) return { kind: 'off' };
  if (job.pays === 'person' || ref === undefined) return { kind: 'person' };
  const parts = splitRef(ref);
  const provider = providersOf(config).find((p) => String(p.id) === parts?.providerId);
  if (provider?.kind !== 'subscription') {
    return {
      kind: 'key',
      provider: provider ? String(provider.label) : (parts?.providerId ?? ref),
    };
  }
  if (job.holder === undefined) return { kind: 'person' };
  const plan: Service = isService(provider.service) ? provider.service : 'claude';
  // Only an administrator's answer says who holds an account, and only a proxy that answers can have one spent.
  if (accounts?.proxy.state !== 'up' || accounts.people === undefined) {
    return { kind: 'unknown', plan };
  }
  const given = accountsOfService(accounts.accounts, plan, job.holder);
  return given.length > 0
    ? { kind: 'accounts', plan, accounts: given }
    : { kind: 'no_account', plan };
}

/** One row per job, in the order the service lists them. */
export function jobRows(
  config: Config,
  staged: Staged,
  jobs: readonly ModelJob[],
  accounts: AccountsAnswer | undefined,
): JobRow[] {
  const catalog = modelGroups(providersOf(config));
  return jobs.map((job) => {
    const chosen = chosenOf(config, staged, job);
    const followed = jobs.find((other) => other.id === job.follows);
    const lead = followed ? chosenOf(config, staged, followed) : undefined;
    /** A followed job's model is what it runs on now, chosen or default, as the loader reads it. */
    const fallback = followed ? (lead ?? followed.fallback) : job.fallback;
    /** A summary with no model of its own is written by whatever the conversation runs on, so no model is named for who pays. */
    const unnamed = job.follows === 'conversation' || job.follows === 'voice';
    const running = chosen ?? (unnamed ? undefined : fallback);
    return {
      job,
      chosen,
      fallback,
      follows: lead === undefined ? undefined : job.follows,
      staged: Object.hasOwn(staged.edits, pathKey(job.path)),
      candidates: catalog.filter(
        (group) =>
          group.models.length > 0 &&
          (job.kinds === undefined || job.kinds.includes(String(group.provider.kind))),
      ),
      payer: payerOf(config, job, running, accounts),
      effort: effortOf(config, staged, job, running ?? fallback ?? undefined),
    };
  });
}
