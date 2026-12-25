/**
 * TENANT-ONLY. What Vera has for the person, on the new chat screen where the suggestions are: the rows that wait, the one that
 * stops something first and open, and under them the quiet lines of what was done. While nothing waits the suggestions stay.
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useRecoilState } from 'recoil';
import { useMediaQuery } from '@librechat/client';
import { useInitiativeRows } from '~/data-provider/Initiative/rows';
import { PHONE_QUERY } from '~/components/RightPanel/rightPanelModel';
import { useLocalize } from '~/hooks';
import RowList from './RowList';
import store from '~/store';

/** On a phone this many rows show and the rest is one line, so the composer stays near. */
const PHONE_ROWS = 2;

export default function Initiative({ fallback }: { fallback: ReactNode }) {
  const localize = useLocalize();
  const phone = useMediaQuery(PHONE_QUERY);
  const rows = useInitiativeRows();
  const [focus, setFocus] = useRecoilState(store.askFocus);
  /** Rows that said what became of them and folded away: their source still holds them a little longer. */
  const [gone, setGone] = useState<readonly string[]>([]);
  const left = rows.filter((row) => !gone.includes(row.id));
  const waiting = left.some((row) => row.state !== 'done');
  if (left.length === 0) {
    return fallback;
  }
  return (
    <>
      {!waiting && fallback}
      {/* `ChatView` keeps the composer on screen under a list marked so. */}
      <div className="mt-4 w-full max-w-2xl" data-initiative={waiting ? '' : undefined}>
        <RowList
          rows={left}
          label={localize('com_ui_waiting_title')}
          limit={phone ? PHONE_ROWS : undefined}
          openBlocking
          focusId={focus}
          onFocused={() => setFocus(null)}
          onGone={(id) => setGone((current) => [...current, id])}
        />
      </div>
    </>
  );
}
