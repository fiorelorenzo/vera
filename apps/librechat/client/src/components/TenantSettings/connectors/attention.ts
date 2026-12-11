import type { ConnectorCheckRecord } from '../types';
import type { KeyStatus } from './ops';
import { rowState } from './rowState';
import type { TranslationKeys } from '~/hooks';

/**
 * What needs the person in the Connectors area (LOR-797), worst first: a connector whose last check failed, one waiting for a sign-in
 * or a key. Each item names its row and carries the way to it. It reads what the page already
 * holds (the last check the service kept, the key's state, the linked list), so it never makes a call of its own and never says
 * "all is well": with nothing to say the strip is absent.
 */
export type Attention = {
  id: string;
  level: 'error' | 'warn';
  key: TranslationKeys;
  values: Record<string, string>;
  /** The test id of the row the item points at. */
  row: string;
  /** What the button does: finish a sign-in, or only show the row. */
  action: { kind: 'show' } | { kind: 'finish'; server: string };
};

export type ConnectorFacts = {
  name: string;
  title: string;
  status: KeyStatus;
  check: ConnectorCheckRecord | undefined;
  /** Whether the person holds the wizard this connector's Finish reopens; absent means the input's `canFinish`. */
  finish?: boolean;
};

export function attentionOf(input: {
  connectors: readonly ConnectorFacts[];
  /** The words of a failed check (its code's sentence, else its own reason, else "no reason was given"). */
  failure: (check: ConnectorCheckRecord) => string;
  /** The person holds a wizard, so a sign-in can be finished from the strip. */
  canFinish: boolean;
}): Attention[] {
  const items: Attention[] = [];
  for (const { name, title, status, check, finish } of input.connectors) {
    const state = rowState(status, check);
    const row = `connector-${name}`;
    const values = { name: title };
    if (state === 'failing' && check) {
      items.push({
        id: `connector:${name}:failing`,
        level: 'error',
        key: 'com_tenant_settings_cw_strip_failing',
        values: { ...values, reason: input.failure(check) },
        row,
        action: { kind: 'show' },
      });
    } else if (state === 'sign_in') {
      items.push({
        id: `connector:${name}:sign_in`,
        level: 'warn',
        key: check
          ? 'com_tenant_settings_cw_strip_sign_in_gone'
          : 'com_tenant_settings_cw_strip_sign_in',
        values,
        row,
        action: (finish ?? input.canFinish) ? { kind: 'finish', server: name } : { kind: 'show' },
      });
    } else if (state === 'key') {
      items.push({
        id: `connector:${name}:key`,
        level: 'warn',
        key: 'com_tenant_settings_cw_strip_key',
        values,
        row,
        action: { kind: 'show' },
      });
    }
  }
  // Worst first; within a level the order the page lists them in.
  return [...items.filter((i) => i.level === 'error'), ...items.filter((i) => i.level === 'warn')];
}
