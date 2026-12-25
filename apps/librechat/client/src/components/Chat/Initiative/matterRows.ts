/**
 * TENANT-ONLY. The matters of Vera's rounds as rows: each with its work, a press that opens a chat with its voice, and what the
 * person can say of it; under them, one quiet line of what was checked and found settled.
 */
import { useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { useTranslation } from 'react-i18next';
import { CircleCheck, Sparkles } from 'lucide-react';
import type {
  Matter,
  MatterAction,
  MatterRow,
  MattersAnswer,
} from '~/data-provider/Initiative/matters';
import type { InitiativeRow, RowAction } from './types';
import { useMatterAction, useMattersQuery } from '~/data-provider/Initiative/matters';
import { useAuthContext, useLocalize } from '~/hooks';
import { formatDay, formatTime } from '~/utils/format';
import temporaryStore from '~/store/temporary';

type Localize = ReturnType<typeof useLocalize>;

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const filesOf = (matters: Matter[]) =>
  matters.flatMap((matter) =>
    matter.work.flatMap((work) => (work.kind === 'file' ? [work.path] : [])),
  );

/** The chat a press opens: the matter's voice, and what it rests on and what was prepared in the composer, not yet sent. */
export function chatOf(matter: MatterRow, localize: Localize): string {
  const all = [matter, ...(matter.also ?? [])];
  const files = filesOf(all);
  const prompt = [
    localize('com_ui_matter_prompt', { 0: matter.title }),
    ...all.map((one) => one.summary),
    files.length > 0 ? localize('com_ui_matter_prompt_files', { 0: files.join(', ') }) : '',
    localize('com_ui_matter_prompt_sources', {
      0: all
        .flatMap((one) => one.sources.map((source) => `${source.kind} ${source.ref}`))
        .join(', '),
    }),
  ]
    .filter((part) => part !== '')
    .join('\n\n');
  return `/c/new?spec=${encodeURIComponent(matter.voice)}&prompt=${encodeURIComponent(prompt)}`;
}

export function rowOfMatter(
  matter: MatterRow,
  localize: Localize,
  act: (ids: string[], action: MatterAction) => Promise<unknown>,
  lang?: string,
): InitiativeRow {
  const all = [matter, ...(matter.also ?? [])];
  const ids = all.map((one) => one.id);
  const files = filesOf(all);
  const questions = all.flatMap((one) =>
    one.work.flatMap((work) => (work.kind === 'question' ? [work.text] : [])),
  );
  /** A deadline keeps its hour however far off it is: two things at the same time is what a row may be about. */
  const deadline =
    matter.deadline == null
      ? undefined
      : `${formatDay(matter.deadline, lang)}, ${formatTime(matter.deadline, lang)}`;
  const say = (action: MatterAction, label: string, consequence?: string): RowAction => ({
    id: action,
    label,
    consequence,
    run: async () => {
      try {
        await act(ids, action);
      } catch {
        throw new Error(localize('com_ui_ask_error_unreachable'));
      }
    },
  });
  return {
    id: `matter:${matter.id}`,
    kind: 'matter',
    voice: matter.voiceLabel,
    icon: Sparkles,
    title: matter.title,
    note: matter.note ?? deadline,
    state: matter.state,
    summary: matter.summary,
    facts: [
      ...(deadline ? [{ label: localize('com_ui_matter_deadline'), value: deadline }] : []),
      ...(files.length > 0
        ? [{ label: localize('com_ui_matter_files'), value: files.map(fileName) }]
        : []),
      ...(questions.length > 0
        ? [{ label: localize('com_ui_matter_question'), value: questions }]
        : []),
    ],
    links: [],
    items: matter.also?.map((other) => ({
      id: other.id,
      title: other.title,
      note: other.voiceLabel,
    })),
    actions: [
      {
        id: 'open',
        label: localize('com_ui_matter_open'),
        to: chatOf(matter, localize),
        run: async () => {},
      },
      say('done', localize('com_ui_matter_done')),
      say('put_off', localize('com_ui_matter_later'), localize('com_ui_matter_later_effect')),
      say('not_interested', localize('com_ui_matter_dismiss')),
    ],
    opens: 'here',
  };
}

export function rowOfChecked(
  checked: MattersAnswer['checked'],
  localize: Localize,
): InitiativeRow | null {
  if (checked.length === 0) {
    return null;
  }
  return {
    id: 'checked',
    kind: 'checked',
    icon: CircleCheck,
    title: localize('com_ui_matter_checked', { count: checked.length }),
    state: 'done',
    facts: [],
    links: [],
    items: checked.map((matter) => ({
      id: matter.id,
      title: matter.title,
      note: matter.voiceLabel,
    })),
    actions: [],
    opens: 'here',
  };
}

/** Where the opening line comes from: the titles of the matters it speaks of. */
export function aboutTitles(answer: MattersAnswer | undefined): string {
  const all = (answer?.rows ?? []).flatMap((row) => [row, ...(row.also ?? [])]);
  return (answer?.line?.about ?? [])
    .flatMap((id) => all.filter((matter) => matter.id === id).map((matter) => matter.title))
    .join(', ');
}

export function useMatters(): MattersAnswer | undefined {
  const { isAuthenticated } = useAuthContext();
  const isTemporary = useRecoilValue(temporaryStore.isTemporary);
  return useMattersQuery(isAuthenticated && !isTemporary).data;
}

export function useMatterRows(): InitiativeRow[] {
  const localize = useLocalize();
  const answer = useMatters();
  const { mutateAsync } = useMatterAction();
  const lang = useTranslation().i18n.language;
  return useMemo(() => {
    const act = (ids: string[], action: MatterAction) => mutateAsync({ ids, action });
    const checked = rowOfChecked(answer?.checked ?? [], localize);
    return [
      ...(answer?.rows ?? []).map((matter) => rowOfMatter(matter, localize, act, lang)),
      ...(checked ? [checked] : []),
    ];
  }, [answer, localize, mutateAsync, lang]);
}
