/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * How she answers this person: three choices of two, saved at once, and one example that follows them. The example is a fixed
 * text of the head's, never a model's.
 */
import { useId } from 'react';
import { Button } from '@librechat/client';
import { useRecoilValue } from 'recoil';
import type { VeraAnswerStyle, VeraChange } from '~/data-provider';
import type { TranslationKeys } from '~/hooks';
import { Segmented } from '~/components/TenantSettings/Choices';
import { Face } from '~/components/Face';
import type { FaceLook } from '~/components/Face/look';
import type { FaceStyle } from '~/components/Face/ids';
import SettledChoice from './SettledChoice';
import { useLocalize } from '~/hooks';
import store from '~/store';

type Key = keyof VeraAnswerStyle;

const ROWS: ReadonlyArray<{
  key: Key;
  label: TranslationKeys;
  options: ReadonlyArray<[string, TranslationKeys]>;
}> = [
  {
    key: 'length',
    label: 'com_vera_answer_length',
    options: [
      ['brief', 'com_vera_answer_brief'],
      ['full', 'com_vera_answer_full'],
    ],
  },
  {
    key: 'tone',
    label: 'com_vera_answer_tone',
    options: [
      ['warm', 'com_vera_answer_warm'],
      ['direct', 'com_vera_answer_direct'],
    ],
  },
  {
    key: 'address',
    label: 'com_vera_answer_address',
    options: [
      ['informal', 'com_vera_answer_informal'],
      ['formal', 'com_vera_answer_formal'],
    ],
  },
];

/** The example answer, by length, tone and address. */
const EXAMPLES = {
  brief: {
    warm: {
      informal: 'com_vera_example_brief_warm_informal',
      formal: 'com_vera_example_brief_warm_formal',
    },
    direct: {
      informal: 'com_vera_example_brief_direct_informal',
      formal: 'com_vera_example_brief_direct_formal',
    },
  },
  full: {
    warm: {
      informal: 'com_vera_example_full_warm_informal',
      formal: 'com_vera_example_full_warm_formal',
    },
    direct: {
      informal: 'com_vera_example_full_direct_informal',
      formal: 'com_vera_example_full_direct_formal',
    },
  },
} as const satisfies Record<string, Record<string, Record<string, TranslationKeys>>>;

export default function VeraAnswerSection({
  answer,
  look,
  faceStyle,
  onChange,
  onSettle,
  labelledBy,
  labels,
  reset = true,
}: {
  answer: VeraAnswerStyle;
  /** Her face beside the example, where faces are on. */
  look: FaceLook | undefined;
  faceStyle: FaceStyle;
  onChange: (change: VeraChange, later?: boolean) => void;
  onSettle: () => void;
  /** A heading of the page's own, in place of the section's. */
  labelledBy?: string;
  /** The page's own words for some of the rows, where she is the one asking. */
  labels?: Partial<Record<Key, TranslationKeys>>;
  /** Whether the way back to how she was set up, or the line saying she is still so, is shown. */
  reset?: boolean;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const lang = useRecoilValue(store.lang);
  /* English has one "you": the choice between two is asked only where the language has both. */
  const rows = lang.startsWith('en') ? ROWS.filter((row) => row.key !== 'address') : ROWS;
  const example =
    EXAMPLES[answer.length ?? 'brief'][answer.tone ?? 'warm'][answer.address ?? 'informal'];
  const chosen = Object.keys(answer).length > 0;

  return (
    <section aria-labelledby={labelledBy ?? headingId} className="flex flex-col gap-3">
      {labelledBy ? null : (
        <h3 id={headingId} className="text-base font-semibold">
          {localize('com_vera_answer_title')}
        </h3>
      )}
      {rows.map((row) => (
        <div key={row.key} className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="text-text-secondary w-28 text-sm">
            {localize(labels?.[row.key] ?? row.label)}
          </span>
          <SettledChoice onSettle={onSettle}>
            {(walking) => (
              <Segmented
                label={localize(labels?.[row.key] ?? row.label)}
                value={answer[row.key]}
                onChange={(value) => onChange({ part: 'answer', key: row.key, value }, walking())}
                options={row.options.map(([value, label]) => ({ value, label: localize(label) }))}
              />
            )}
          </SettledChoice>
        </div>
      ))}
      <figure className="border-border-medium mt-1 rounded-lg border p-4">
        <figcaption className="text-text-secondary mb-3 text-xs">
          {localize('com_vera_answer_example')}
        </figcaption>
        <p className="bg-surface-tertiary ml-auto w-fit max-w-full rounded-lg px-3 py-2 text-sm">
          {localize('com_vera_answer_question')}
        </p>
        <div className="mt-3 flex items-start gap-3">
          {look ? (
            <Face still look={look} faceStyle={faceStyle} className="size-8 shrink-0" />
          ) : null}
          <p aria-live="polite" data-testid="vera-example" className="min-w-0 text-sm">
            {localize(example)}
          </p>
        </div>
      </figure>
      {reset ? (
        <div className="flex flex-wrap items-center gap-2">
          {chosen ? (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => onChange({ part: 'answer', reset: true })}
            >
              {localize('com_vera_answer_reset')}
            </Button>
          ) : (
            <p className="text-text-secondary text-xs">{localize('com_vera_answer_unset')}</p>
          )}
        </div>
      ) : null}
    </section>
  );
}
