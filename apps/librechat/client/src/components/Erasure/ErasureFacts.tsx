import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

const SECTIONS: Array<{ title: string; items: string[] }> = [
  {
    title: 'com_erase_goes_title',
    items: [
      'com_erase_goes_chats',
      'com_erase_goes_memory',
      'com_erase_goes_made',
      'com_erase_goes_connected',
      'com_erase_goes_account',
      'com_erase_goes_address',
    ],
  },
  {
    title: 'com_erase_passed_title',
    items: ['com_erase_passed_projects', 'com_erase_passed_shared', 'com_erase_passed_accounts'],
  },
  {
    title: 'com_erase_stays_title',
    items: [
      'com_erase_stays_audit',
      'com_erase_stays_backups',
      'com_erase_stays_history',
      'com_erase_stays_shared_memory',
      'com_erase_stays_text',
      'com_erase_stays_outside',
      'com_erase_stays_google',
      'com_erase_stays_logs',
    ],
  },
];

/** The lines that speak of the person: said to them as "you" (`<key>_self`), to an administrator as somebody else. */
const OF_THE_PERSON: Record<string, true> = {
  com_erase_goes_account: true,
  com_erase_goes_address: true,
  com_erase_stays_audit: true,
  com_erase_stays_history: true,
  com_erase_stays_shared_memory: true,
  com_erase_stays_text: true,
  com_erase_stays_outside: true,
  com_erase_stays_google: true,
};

/** What an erasure removes, passes on and keeps: the same facts for the person asking (`self`) and for an administrator. */
export function ErasureFacts({ self = false }: { self?: boolean }) {
  const localize = useLocalize();
  return (
    <div className="space-y-3 text-sm">
      {SECTIONS.map((section) => (
        <section key={section.title}>
          <h4 className="text-text-primary font-semibold">
            {localize(section.title as TranslationKeys)}
          </h4>
          <ul className="text-text-secondary mt-1 list-disc space-y-1 pl-5">
            {section.items.map((item) => (
              <li key={item}>
                {localize((self && OF_THE_PERSON[item] ? `${item}_self` : item) as TranslationKeys)}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
