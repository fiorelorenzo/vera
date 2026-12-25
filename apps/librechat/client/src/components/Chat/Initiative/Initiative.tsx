/**
 * TENANT-ONLY. What Vera has for the person, on the new chat screen where the suggestions are: the rows that wait, the one that
 * stops something first and open, and under them the quiet lines of what was done. While nothing waits the suggestions stay.
 */
import { useEffect, useRef, useState } from 'react';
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
  const [focus, setFocus] = useRecoilState(store.askFocus);
  const rows = useInitiativeRows(focus);
  const waiting = rows.filter((row) => row.state !== 'done' && row.closed == null).length;
  /* Filled after the region is on the page, and only as the number grows, so each arrival is read out once. */
  const [said, setSaid] = useState('');
  const counted = useRef(0);
  useEffect(() => {
    if (waiting === counted.current) {
      return;
    }
    setSaid(waiting > counted.current ? localize('com_ui_question_line', { count: waiting }) : '');
    counted.current = waiting;
  }, [waiting, localize]);
  return (
    <>
      <p className="sr-only" role="status">
        {said}
      </p>
      <RowList
        rows={rows}
        label={localize('com_ui_waiting_title')}
        idle={fallback}
        pinsComposer
        limit={phone ? PHONE_ROWS : undefined}
        openBlocking
        focusId={focus}
        onFocused={() => setFocus(null)}
        className="mt-4 max-w-2xl"
      />
    </>
  );
}
