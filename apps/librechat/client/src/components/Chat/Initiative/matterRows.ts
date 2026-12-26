/**
 * TENANT-ONLY. The matters of Vera's rounds as rows: each with its work, a press that opens a chat with its voice, and what the
 * person can say of it; under them, one quiet line of what was checked and found settled.
 */
import { useEffect, useMemo, useState, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useChatFormContext } from '~/Providers/ChatFormContext';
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
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import { formatDay, formatTime } from '~/utils/format';
import temporaryStore from '~/store/temporary';

type Localize = ReturnType<typeof useLocalize>;

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const filesOf = (matters: Matter[]) =>
  matters.flatMap((matter) =>
    matter.work.flatMap((work) => (work.kind === 'file' ? [work.path] : [])),
  );

/** What the composer of a matter's chat starts with: what it rests on and what was prepared. */
export function promptOf(matter: Matter & Pick<MatterRow, 'also'>, localize: Localize): string {
  const all = [matter, ...(matter.also ?? [])];
  const files = filesOf(all);
  return [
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
}

/** The chat a press opens: the matter's voice. Only its id is in the address: its words are from mail and pages of others. */
export function chatOf(matter: MatterRow): string {
  return `/c/new?spec=${encodeURIComponent(matter.voice)}&matter=${encodeURIComponent(matter.id)}`;
}

export function rowOfMatter(
  matter: MatterRow,
  localize: Localize,
  act: (ids: string[], action: MatterAction) => Promise<unknown>,
  lang?: string,
): InitiativeRow {
  const all = [matter, ...(matter.also ?? [])];
  /** The row's own matter last: should one of the others fail, the row is still there to say so. */
  const ids = [...all.slice(1), matter].map((one) => one.id);
  const files = filesOf(all);
  const questions = all.flatMap((one) =>
    one.work.flatMap((work) => (work.kind === 'question' ? [work.text] : [])),
  );
  /** A deadline keeps its hour however far off it is: two things at the same time is what a row may be about. */
  const deadline =
    matter.deadline == null
      ? undefined
      : `${formatDay(matter.deadline, lang)}, ${formatTime(matter.deadline, lang)}`;
  const say = (
    action: MatterAction,
    label: string,
    said: string,
    consequence?: string,
  ): RowAction => ({
    id: action,
    label,
    said,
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
    /** Nothing is stopped by a matter, a question of it included: only a job's question is `blocking`. */
    state: 'waiting',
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
        to: chatOf(matter),
        run: async () => {},
      },
      say('done', localize('com_ui_matter_done'), localize('com_ui_matter_said_done')),
      say(
        'put_off',
        localize('com_ui_matter_later'),
        localize('com_ui_matter_said_later'),
        localize('com_ui_matter_later_effect'),
      ),
      say(
        'not_interested',
        localize('com_ui_matter_dismiss'),
        localize('com_ui_matter_said_dismissed'),
      ),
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

/** The rows the opening line speaks of come first, in the order it names them: the line and its row are one matter. */
export function spokenFirst(answer: MattersAnswer): MatterRow[] {
  const about = answer.line?.about ?? [];
  const rank = (row: MatterRow) => {
    const at = about.findIndex((id) => [row, ...(row.also ?? [])].some((one) => one.id === id));
    return at < 0 ? about.length : at;
  };
  return [...answer.rows].sort((a, b) => rank(a) - rank(b));
}

/** What the rounds hold, for a new chat of an installation that has them on: none in a temporary chat, cached answers included. */
function useMattersRead() {
  const { isAuthenticated } = useAuthContext();
  const isTemporary = useRecoilValue(temporaryStore.isTemporary);
  const enabled = useGetStartupConfig().data?.initiativeEnabled === true;
  const { data, isError, refetch } = useMattersQuery(isAuthenticated && enabled && !isTemporary);
  /** A held copy whose read failed holds room for nothing. */
  return {
    answer: isTemporary || !enabled || (isError && data?.held != null) ? undefined : data,
    failed: isError,
    refetch,
  };
}

export function useMatters(): MattersAnswer | undefined {
  return useMattersRead().answer;
}

/**
 * The composer of a chat opened on a matter (`?matter=<id>`): once the matters are read, its words take the id's place in the
 * address, on this page only, where `useQueryParams` puts them in the composer and strips them. An id no longer listed is dropped,
 * and so is the request when the read fails or the person has typed meanwhile: a late answer takes no words of theirs.
 */
export function useOpenMatter(): void {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const { answer, failed, refetch } = useMattersRead();
  const { getValues } = useChatFormContext();
  const [asked, setAsked] = useState<{ id: string; spec: string; reread?: boolean } | null>(null);
  const reading = useRef(false);
  const id = params.get('matter');
  const spec = params.get('spec') ?? '';
  useEffect(() => {
    if (id != null) {
      setAsked({ id, spec });
    }
  }, [id, spec]);
  useEffect(() => {
    if (asked == null) {
      return;
    }
    if (failed) {
      setAsked(null);
      return;
    }
    if (answer == null || answer.held != null) {
      return;
    }
    const typed = Boolean(getValues('text'));
    /** A matter may be grouped under another's row. */
    const matter = typed
      ? undefined
      : answer.rows
          .flatMap((row): Array<Matter & Pick<MatterRow, 'also'>> => [row, ...(row.also ?? [])])
          .find((row) => row.id === asked.id);
    /** A press on a notification comes before the kept list has the matter: the list is read once more. */
    if (!matter && !typed && !asked.reread) {
      if (!reading.current) {
        reading.current = true;
        void refetch().finally(() => {
          reading.current = false;
          setAsked((current) => current && { ...current, reread: true });
        });
      }
      return;
    }
    setAsked(null);
    setParams(
      matter
        ? new URLSearchParams({ spec: asked.spec, prompt: promptOf(matter, localize) })
        : new URLSearchParams(asked.spec ? { spec: asked.spec } : {}),
      { replace: true },
    );
  }, [asked, answer, failed, getValues, localize, refetch, setParams]);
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
      ...(answer ? spokenFirst(answer) : []).map((matter) =>
        rowOfMatter(matter, localize, act, lang),
      ),
      ...(checked ? [checked] : []),
    ];
  }, [answer, localize, mutateAsync, lang]);
}
