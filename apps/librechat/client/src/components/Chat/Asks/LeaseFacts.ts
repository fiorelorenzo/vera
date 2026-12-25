/**
 * TENANT-ONLY. What a question about leasing a key says in the person's language: its title, the three answers and what the key is
 * for. The answer sent back stays the service's own word.
 */
import type { TranslationKeys } from '~/hooks';

export const leaseTitle = 'com_ui_ask_lease_title' as const satisfies TranslationKeys;

/** The words the service writes on a lease's gate (`src/services/dispatch/run-lease.mjs`): matched exactly, anything else is shown as written. */
const OPTION_WORD = {
  'Allow once': 'com_ui_ask_lease_once',
  'Allow for 30 days': 'com_ui_ask_lease_standing',
  Deny: 'com_ui_ask_lease_deny',
} as const satisfies Record<string, TranslationKeys>;

export function leaseOption(option: string, localize: (key: TranslationKeys) => string): string {
  return Object.hasOwn(OPTION_WORD, option)
    ? localize(OPTION_WORD[option as keyof typeof OPTION_WORD])
    : option;
}

/** The scope of the question, in words: "host prod.example.com", "repository acme/site". */
export function scopeText(
  scope: string | null,
  localize: (key: TranslationKeys, values?: Record<string, string>) => string,
): string | null {
  if (scope == null) {
    return null;
  }
  const at = scope.indexOf(':');
  const name = scope.slice(at + 1);
  if (scope.startsWith('host:')) {
    return localize('com_ui_ask_lease_scope_host', { 0: name });
  }
  return scope.startsWith('repo:') ? localize('com_ui_ask_lease_scope_repo', { 0: name }) : null;
}
