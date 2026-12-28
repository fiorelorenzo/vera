import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { Job, Path } from '../types';
import type { TranslationKeys } from '~/hooks';
import { isEmail, normalizeEmail, ownerOf, rosterOf } from './ops';

/**
 * Changing a person's address (`docs/administer/multi-user.md`, "A person's address changes"): the Settings service moves every place the tenant file keys
 * them by address, then the head gives their account the new one. An action with its own last step that says what it does, not a staged change.
 */

export type ChangeAddressResult = {
  changed: true;
  email: string;
  from: string;
  /** Whether the head gave the person's account the new address (false when it had it already, or they have no account yet). */
  renamed: boolean;
  /** The file's half: `unchanged` when it had already moved, else the job that applies the change. */
  settings?: { unchanged?: boolean; job?: Job };
};

export type ChangeAddressJudgement = { dryRun: true; email: string; from: string };

const URL_OF = () => `${apiBaseUrl()}/api/tenant/people/change-address`;

export function useChangeAddress() {
  const queryClient = useQueryClient();
  return useMutation<
    ChangeAddressResult,
    unknown,
    { email: string; newEmail: string; confirmAccount?: string }
  >((body) => request.post(URL_OF(), body), {
    // Both halves change what People shows: the head's accounts and links, and the Settings service's rosters.
    onSettled: () => {
      void queryClient.invalidateQueries(['tenant-invites']);
      void queryClient.invalidateQueries(['tenant-people']);
      void queryClient.invalidateQueries(['tenant-settings']);
    },
  });
}

/**
 * The head's judgement of a change, without making it (`dryRun: true`): every check the change itself runs, so the last step of the dialog is drawn from what the change
 * would meet. A refusal is the same error the change gives; nothing is written either way.
 */
export function useJudgeChangeAddress() {
  return useMutation<
    ChangeAddressJudgement,
    unknown,
    { email: string; newEmail: string; confirmAccount?: string }
  >((body) => request.post(URL_OF(), { ...body, dryRun: true }));
}

/** The refusal code of a failed answer, its status and, for an address an account already holds, whose account it is. */
export function changeAddressFailure(error: unknown): {
  code: string | undefined;
  status: number | undefined;
  account: { id: string; name: string } | undefined;
} {
  const response = (
    error as {
      response?: {
        status?: number;
        data?: { code?: string; account?: { id?: string; name?: string } };
      };
    } | null
  )?.response;
  const account = response?.data?.account;
  return {
    code: response?.data?.code,
    status: response?.status,
    account: account?.id ? { id: account.id, name: account.name ?? '' } : undefined,
  };
}

const CODES = [
  'taken',
  'ended',
  'not_listed',
  'forbidden',
  'owner',
  'owner_only',
  'beyond',
  'sync_account',
  'same_address',
  'bad_email',
  'settings_unreachable',
  'account_not_renamed',
  'account_not_restored',
  'erasing',
  'person_account',
] as const;

/** The key of the sentence for what the head refused with, or the general one. */
export function changeAddressProblemKey(code: string | undefined): TranslationKeys {
  const known = CODES.find((candidate) => candidate === code);
  return `com_tenant_settings_people_address_error_${known ?? 'failed'}` as TranslationKeys;
}

// ---- what moves ----------------------------------------------------------------------------------------------------

type Config = Record<string, any> | undefined;
const list = (value: unknown): Array<Record<string, any>> => (Array.isArray(value) ? value : []);

/**
 * The places of the file the person's address is written in, as paths: the same slots the Settings service moves (`src/tenant/address-slots.mjs`), read from
 * what this page was given. A voice or a connector of another person is a stub here, so what the person owns may be more than this finds; the service moves all
 * of it, and the paths are only what the last step reads its restart class from.
 */
export function addressPaths(config: Config, raw: string): Path[] {
  const wanted = normalizeEmail(raw);
  const paths: Path[] = [];
  const at = (path: Path, value: unknown) => {
    if (typeof value === 'string' && normalizeEmail(value) === wanted) paths.push(path);
  };
  at(['access', 'owner'], config?.access?.owner);
  list(config?.roles).forEach((role, i) =>
    list(role.members as unknown).forEach((member, j) => at(['roles', i, 'members', j], member)),
  );
  list(config?.voices).forEach((voice, i) => at(['voices', i, 'owner'], voice.owner));
  list(config?.servers).forEach((server, i) => at(['servers', i, 'owner'], server.owner));
  list(config?.inbox?.senders).forEach((sender, i) =>
    at(['inbox', 'senders', i, 'email'], sender.email),
  );
  list(config?.models?.providers).forEach((provider, i) =>
    list(provider.grants).forEach((grant, j) =>
      at(['models', 'providers', i, 'grants', j, 'who'], grant.who),
    ),
  );
  for (const [name, secret] of Object.entries<Record<string, any>>(config?.secrets ?? {})) {
    at(['secrets', name, 'owner'], secret?.owner);
    list(secret?.grants).forEach((grant, j) =>
      at(['secrets', name, 'grants', j, 'person'], grant.person),
    );
  }
  return paths;
}

/** Whether the file names `raw` anywhere (a role, an owner, an inbox sender, a grant): such an address is somebody's already. */
export const isNamedInFile = (config: Config, raw: string): boolean =>
  addressPaths(config, raw).length > 0;

export type NewAddressProblem =
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 'same' }
  | { kind: 'owner' }
  | { kind: 'taken'; role: string | null };

/** Why `raw` cannot be a person's new address, or null. `empty` is not shown as a problem: nothing has been typed yet. */
export function newAddressProblem(
  raw: string,
  from: string,
  config: Config,
): NewAddressProblem | null {
  if (raw.trim() === '') return { kind: 'empty' };
  if (!isEmail(raw)) return { kind: 'invalid' };
  const email = normalizeEmail(raw);
  if (email === normalizeEmail(from)) return { kind: 'same' };
  if (email === ownerOf(config)) return { kind: 'owner' };
  if (isNamedInFile(config, email))
    return { kind: 'taken', role: rosterOf(config).get(email) ?? null };
  return null;
}
