/**
 * TENANT-ONLY. What the question card says when the question is about leasing a key (LOR-1151): which key, for which host or repository, and who asks, in place of
 * the question's text, and the three answers in the person's language. The answer itself stays the option's position (`GateAsk`). Drawn on the action card's frame (LOR-997):
 * the rows are the card's facts band, and the "waiting" is the card's chip.
 */
import type { CardFact } from '@librechat/chat/components';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import type { LeaseFacts as LeaseFactsModel } from '~/hooks/useTenantAsks';

export const leaseTitle = 'com_ui_ask_lease_title' as const satisfies TranslationKeys;

/** The words the service writes on a lease's gate (`packages/dispatch-mcp/run-lease.mjs`): matched exactly, anything else is shown as written. */
const OPTION_WORD = {
  'Allow once': 'com_ui_ask_lease_once',
  'Allow for 30 days': 'com_ui_ask_lease_standing',
  Deny: 'com_ui_ask_lease_deny',
} as const satisfies Record<string, TranslationKeys>;

const STANDING = 'Allow for 30 days';

export const isDeny = (option: string): boolean => option === 'Deny';

export function leaseOption(option: string, localize: (key: TranslationKeys) => string): string {
  return Object.hasOwn(OPTION_WORD, option)
    ? localize(OPTION_WORD[option as keyof typeof OPTION_WORD])
    : option;
}

/** The scope of the question, in words: "host prod.example.com", "repository acme/site". */
function scopeText(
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

/** The facts band of a lease's question: the key (with its kind and whether it is shared), what it is for, and who asks. */
export function leaseFacts(
  lease: LeaseFactsModel,
  localize: ReturnType<typeof useLocalize>,
): CardFact[] {
  const scope = scopeText(lease.scope, localize);
  const kind = [lease.type, lease.class === 'shared' ? localize('com_access_class_shared') : null]
    .filter(Boolean)
    .join(' · ');
  const facts: CardFact[] = [
    {
      key: 'secret',
      label: localize('com_ui_ask_lease_key'),
      value: (
        <>
          {lease.secret}
          {kind ? (
            <span className="text-text-secondary ml-1.5 text-xs font-normal">{kind}</span>
          ) : null}
        </>
      ),
    },
  ];
  if (scope) {
    facts.push({ key: 'scope', label: localize('com_ui_ask_lease_for'), value: scope });
  }
  if (lease.asker) {
    facts.push({ key: 'asker', label: localize('com_ui_ask_lease_asks'), value: lease.asker });
  }
  return facts;
}

/** What the longer yes means, said under the buttons only when it is offered. */
export function LeaseNote({ options }: { options: string[] }) {
  const localize = useLocalize();
  return (
    <p className="text-text-secondary mt-2 text-xs" data-testid="ask-lease-note">
      {localize(
        options.includes(STANDING)
          ? 'com_ui_ask_lease_note_standing'
          : 'com_ui_ask_lease_note_once',
      )}
    </p>
  );
}
