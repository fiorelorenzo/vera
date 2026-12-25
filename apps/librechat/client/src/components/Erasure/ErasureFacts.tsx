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
    ],
  },
  {
    title: 'com_erase_passed_title',
    items: [
      'com_erase_passed_projects',
      'com_erase_passed_shared',
      'com_erase_passed_accounts',
    ],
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
      'com_erase_stays_logs',
    ],
  },
];

/** What an erasure removes, passes on and keeps: the same words for the person asking and for an administrator. */
export function ErasureFacts() {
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
              <li key={item}>{localize(item as TranslationKeys)}</li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
