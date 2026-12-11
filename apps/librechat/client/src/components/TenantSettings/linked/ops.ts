import type { StatusTone } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import { LOOK } from '~/components/Status/vocabulary';
/**
 * Linking WhatsApp and Telegram (LOR-782, LOR-937). The service answers one row per account (each person's own, and every person's for an administrator), read back from the server every time,
 * and runs each pairing as a flow this page polls and the person finishes. This file is the pure logic of both: what a row says and
 * offers, which step of the wizard a flow is on, and how a wait is counted down. No React, so each rule is unit tested; the service
 * still judges every request and its refusal is shown in its own words.
 */

export type AccountKind = 'whatsapp' | 'telegram';
export type AccountState = 'linked' | 'not-linked' | 'expired' | 'not-running';

/** A linked account's state as colour, icon and words (the words are `LINKED_STATE_TEXT`), the same wherever it is drawn. */
export const LINKED_LOOK: Record<AccountState, { tone: StatusTone; icon: LucideIcon }> = {
  linked: LOOK.done,
  'not-linked': LOOK.unknown,
  expired: LOOK.attention,
  'not-running': LOOK.failed,
};

export const LINKED_STATE_TEXT = {
  linked: 'com_tenant_settings_linked_state_linked',
  'not-linked': 'com_tenant_settings_linked_state_not_linked',
  expired: 'com_tenant_settings_linked_state_expired',
  'not-running': 'com_tenant_settings_linked_state_not_running',
} as const;

export type FlowStatus =
  | 'starting'
  | 'qr'
  | 'number'
  | 'code'
  | 'password'
  | 'checking'
  | 'linked'
  | 'failed'
  | 'cancelled'
  | 'expired';

export type FlowErrorCode =
  | 'bad_phone'
  | 'bad_code'
  | 'code_expired'
  | 'bad_password'
  | 'bad_key'
  | 'wait'
  | 'wrong_account'
  | 'unreachable'
  | 'timeout'
  | 'no_docker'
  | 'failed';

export type InputField = 'phone' | 'code' | 'password';
export type Method = 'qr' | 'code';

export type Flow = {
  id: string;
  kind: AccountKind;
  method: Method | null;
  status: FlowStatus;
  awaiting: InputField | null;
  qr: string | null;
  pairingCode: string | null;
  codeVia: 'app' | 'sms' | 'call' | 'other' | null;
  as: string | null;
  chats: number | null;
  errorCode: FlowErrorCode | null;
  waitSeconds: number | null;
  expiresAt: string;
};

/** One account of the list: the caller's own (`mine`, with its `as` and its open flow) or, for an administrator, another person's (read only). */
export type Account = {
  kind: AccountKind;
  /** The tenant file's server name (`whatsapp-<key>`, `telegram-<key>`). */
  server: string;
  /** The email of the person it belongs to. */
  owner: string;
  mine: boolean;
  state: AccountState;
  as: string | null;
  blocked: null | 'no-admin-key';
  canLink: boolean;
  canRemove: boolean;
  tools: string[];
  /** A voice mounts the service whole, so it can do everything the service offers. */
  allTools?: boolean;
  flow: Flow | null;
};

/** The installation's one Telegram application (API id and hash), entered once by an administrator. */
export type TelegramApp = {
  needsKey: boolean;
  keyPending: boolean;
  canSaveKey: boolean;
};

export type LinkedAnswer = {
  accounts: Account[];
  /** Which kinds the caller may add an account of. */
  may: { add: Record<AccountKind, boolean> };
  telegram: TelegramApp;
};

/** The names of the two services are their own, in every language. */
export const KIND_TITLE: Record<AccountKind, string> = {
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
};

/** How often the list is read again while a service is being started with a key just saved. */
export const LIST_POLL_MS = 5_000;
/** How often an open flow is read again (the QR rotates, the service moves on by itself). */
export const FLOW_POLL_MS = 2_000;

export const listPollInterval = (answer: LinkedAnswer | undefined): number | false =>
  answer?.telegram.keyPending === true &&
  answer.accounts.some((account) => account.kind === 'telegram' && account.state === 'not-running')
    ? LIST_POLL_MS
    : false;

const ACTIVE: readonly FlowStatus[] = ['starting', 'qr', 'number', 'code', 'password', 'checking'];
export const isFlowActive = (status: FlowStatus): boolean => ACTIVE.includes(status);
export const isFlowEnded = (status: FlowStatus): boolean => !isFlowActive(status);
export const flowPollInterval = (flow: Pick<Flow, 'status'> | undefined): number | false =>
  flow === undefined || isFlowActive(flow.status) ? FLOW_POLL_MS : false;

/** The answers that keep the flow open on its step: the field is shown again with the reason under it. */
export const SOFT_ERRORS: readonly FlowErrorCode[] = [
  'bad_phone',
  'bad_code',
  'code_expired',
  'bad_password',
];
export const softError = (flow: Flow): FlowErrorCode | null =>
  flow.errorCode !== null && isFlowActive(flow.status) && SOFT_ERRORS.includes(flow.errorCode)
    ? flow.errorCode
    : null;

/** The fields whose value is emptied the moment it is sent: a code or a password is never kept, the number stays to be corrected. */
export const clearsOnSend = (field: InputField): boolean => field !== 'phone';

/** The flow that ended on something other than a link: its sentence and a way to start again. */
export const hasFailed = (flow: Flow | null): boolean =>
  flow !== null && isFlowEnded(flow.status) && flow.status !== 'linked';

/** The row as the list draws it. */
export type RowView = {
  state: AccountState;
  /** What the row's second line says: why Link is not offered, or that the service is starting. */
  note: null | 'blocked' | 'starting' | 'not-running';
  /** `link` starts a pairing, `link-again` replaces one that exists or ran out. */
  button: 'link' | 'link-again';
  enabled: boolean;
};

export function rowView(account: Account, telegram: TelegramApp): RowView {
  const button = account.state === 'linked' || account.state === 'expired' ? 'link-again' : 'link';
  let note: RowView['note'] = null;
  if (account.blocked === 'no-admin-key') note = 'blocked';
  else if (account.state === 'not-running' && account.kind === 'telegram' && telegram.keyPending)
    note = 'starting';
  // A Telegram without its application is not running yet: its link starts with the Key step. Any other stopped service has nothing to pair.
  else if (account.state === 'not-running' && !(account.kind === 'telegram' && telegram.needsKey))
    note = 'not-running';
  return { state: account.state, note, button, enabled: account.canLink && note === null };
}

/** The start request of a pairing: a link that exists or ran out is replaced, an unlinked one is not (the service refuses a silent replace). */
export function startBody(
  account: Pick<Account, 'kind' | 'state'>,
  method: Method | null,
  phone?: string,
): Record<string, unknown> {
  const replace = account.state === 'linked' || account.state === 'expired' ? true : undefined;
  if (account.kind === 'telegram')
    return replace ? { kind: 'telegram', replace } : { kind: 'telegram' };
  const body: Record<string, unknown> = { kind: 'whatsapp', method: method ?? 'qr' };
  if (method === 'code' && phone) body.phone = phone;
  if (replace) body.replace = true;
  return body;
}

export type StepId = 'before' | 'link' | 'key' | 'number' | 'code' | 'password' | 'check';

/** The steps a pairing walks, in order. The password step exists only for an account that asked for it. */
export function stepsOf(kind: AccountKind, needsKey: boolean, password: boolean): StepId[] {
  if (kind === 'whatsapp') return ['before', 'link', 'check'];
  return [
    ...(needsKey ? (['key'] as const) : []),
    'number',
    'code',
    ...(password ? (['password'] as const) : []),
    'check',
  ];
}

/** The step a wizard opens on, before any flow exists. */
export function firstStep(kind: AccountKind, needsKey: boolean): StepId {
  if (kind === 'whatsapp') return 'before';
  return needsKey ? 'key' : 'number';
}

/**
 * The step a Telegram flow shows. Before the flow exists the person is at the Key step (while the key is still to be saved) or at the
 * Number step (the service is starting the flow). A flow that failed stays where the person last was.
 */
export function telegramStep(flow: Flow | null, keyStep: boolean, last: StepId): StepId {
  if (keyStep) return 'key';
  if (flow === null) return 'number';
  switch (flow.status) {
    case 'starting':
    case 'number':
      return 'number';
    case 'code':
      return 'code';
    case 'password':
      return 'password';
    case 'checking':
    case 'linked':
      return 'check';
    default:
      return last;
  }
}

/** The step a WhatsApp pairing shows: the opening page, the QR or the code, then the check. */
export function whatsappStep(flow: Flow | null, started: boolean, last: StepId): StepId {
  if (!started) return 'before';
  if (flow === null) return 'link';
  switch (flow.status) {
    case 'checking':
    case 'linked':
      return 'check';
    case 'starting':
    case 'qr':
    case 'code':
      return 'link';
    default:
      return last;
  }
}

/** The field a Telegram step takes, by what the service awaits (never by the step alone: the step follows the service). */
export const fieldOf = (flow: Flow | null): InputField | null =>
  flow !== null && isFlowActive(flow.status) ? flow.awaiting : null;

/** Seconds of a wait still to go, from when the answer arrived. */
export function waitLeft(flow: Flow | null, arrivedAt: number, now: number): number {
  if (flow === null || flow.errorCode !== 'wait' || flow.waitSeconds === null) return 0;
  return Math.max(0, Math.ceil(flow.waitSeconds - (now - arrivedAt) / 1000));
}

/** `m:ss` for a countdown. */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** How many different QR pictures one flow has shown, to say after three that nobody scanned them. */
export const QR_GIVE_UP = 3;
/** The wait the head names before a new QR, as the brief says: about 20 seconds. */
export const QR_REFRESH_S = 20;

/** What a request refused says as a code (`{ ok:false, code }`), for the few the wizard words itself. */
export function refusalCode(error: unknown): string | null {
  const code = (error as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return typeof code === 'string' ? code : null;
}
