/**
 * TENANT-ONLY. The cards Vera Code filed without asking, as one quiet row that opens their list, with the switch that has the
 * person told of them once a day.
 */
import { SquareCheck } from 'lucide-react';
import type { InitiativeRow } from '../Initiative/types';
import { useFiledCards } from '~/hooks/useCodeCards';
import { useLocalize } from '~/hooks';

export function useFiledRow(): InitiativeRow | null {
  const localize = useLocalize();
  const { filed, digest, dismiss, setDigest } = useFiledCards();
  // The switch stays while it is on, so a day with no card left can still turn it off.
  if (filed.length === 0 && !digest) {
    return null;
  }
  return {
    id: 'filed',
    kind: 'filed',
    icon: SquareCheck,
    title:
      filed.length === 0
        ? localize('com_ui_code_filed_none')
        : localize('com_ui_code_filed_count', { count: filed.length }),
    state: 'done',
    facts: [],
    links: [],
    items: filed.map((card) => ({
      id: card.id,
      title: card.title,
      note: card.id,
      ...(card.url.startsWith('https://') && {
        link: { label: localize('com_ui_code_open_card'), url: card.url },
      }),
      action: { label: localize('com_ui_ask_dismiss'), run: () => void dismiss(card.id) },
    })),
    toggle: {
      label: localize('com_ui_code_digest'),
      checked: digest,
      onChange: (on) => void setDigest(on),
    },
    actions: [],
    opens: 'here',
  };
}
