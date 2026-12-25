/**
 * TENANT-ONLY. What Vera has for the person, on the new chat screen where the suggestions are: the rows that wait, in two groups
 * (what waits for their answer, what was found for them), and under them the quiet lines of what was done. On a wide screen a row
 * opens in place, the first of them from the start; on a phone each opens in a sheet. While nothing waits the suggestions stay.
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

/** On a phone this many rows of each group show and the rest is one line, so the composer stays near. */
const PHONE_ROWS = 2;

export default function Initiative({ fallback }: { fallback: ReactNode }) {
  const localize = useLocalize();
  const phone = useMediaQuery(PHONE_QUERY);
  const [focus, setFocus] = useRecoilState(store.askFocus);
  const rows = useInitiativeRows(focus);
  const open = rows.filter((row) => row.state !== 'done' && row.closed == null);
  const questions = open.filter((row) => row.kind === 'question').length;
  const matters = open.filter((row) => row.kind === 'matter').length;
  /* Filled after the region is on the page, and only as a number grows, so each arrival is read out once. */
  const [said, setSaid] = useState('');
  const counted = useRef({ questions: 0, matters: 0 });
  useEffect(() => {
    const before = counted.current;
    if (questions === before.questions && matters === before.matters) {
      return;
    }
    const arrived = [
      questions > before.questions ? localize('com_ui_question_line', { count: questions }) : '',
      matters > before.matters ? localize('com_ui_matter_count', { count: matters }) : '',
    ];
    setSaid(arrived.filter((part) => part !== '').join('. '));
    counted.current = { questions, matters };
  }, [questions, matters, localize]);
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
        grouped
        sheet={phone}
        focusId={focus}
        onFocused={() => setFocus(null)}
        className="mt-4 max-w-2xl"
      />
    </>
  );
}
