/** TENANT-ONLY. The cards Vera Code filed without asking, as ticket cards beside the open questions, with how the person is told of them. */
import type { ReactNode } from 'react';
import { CardActions, CardButton, CardFrame, CardHeader } from '@librechat/chat/components';
import { SquareCheck } from 'lucide-react';
import { useFiledCards } from '~/hooks/useCodeCards';
import { useLocalize } from '~/hooks';

/** How many are shown; the older ones come up as these are put away. */
const SHOWN = 3;

export default function FiledCards(): ReactNode {
  const localize = useLocalize();
  const { filed, digest, dismiss, setDigest } = useFiledCards();
  // The switch stays while it is on, so a day with no card left on screen can still turn it off.
  if (filed.length === 0 && !digest) {
    return null;
  }
  return (
    <div className="flex flex-col" data-testid="code-filed">
      {filed.slice(0, SHOWN).map((card) => (
        <CardFrame key={card.id} state="done" labelledBy={`filed-${card.id}`} testId="filed-card">
          <CardHeader
            titleId={`filed-${card.id}`}
            leading={<SquareCheck aria-hidden="true" className="text-text-secondary size-4" />}
            title={card.title}
          />
          <p className="text-text-secondary mt-1 text-xs">
            {localize('com_ui_code_filed', { 0: card.id })}
          </p>
          <CardActions labelledBy={`filed-${card.id}`}>
            {card.url.startsWith('https://') ? (
              <CardButton
                intent="secondary"
                onClick={() => window.open(card.url, '_blank', 'noopener,noreferrer')}
              >
                {localize('com_ui_code_open_card')}
              </CardButton>
            ) : null}
            <CardButton intent="secondary" onClick={() => void dismiss(card.id)}>
              {localize('com_ui_ask_dismiss')}
            </CardButton>
          </CardActions>
        </CardFrame>
      ))}
      <label className="text-text-secondary mt-1 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={digest}
          onChange={(event) => void setDigest(event.target.checked)}
          data-testid="filed-digest"
        />
        {localize('com_ui_code_digest')}
      </label>
    </div>
  );
}
