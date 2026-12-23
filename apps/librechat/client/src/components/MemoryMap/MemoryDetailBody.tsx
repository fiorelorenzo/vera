import type { ReactNode } from 'react';
import { Trash2, X } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { Button } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { RowMenu } from '~/components/TenantSettings/RowMenu';
import { useLocalize } from '~/hooks';
import { formatWhen } from '~/utils/format';
import store from '~/store';
import { ProvenanceLine, TypeChip } from '../MemoryBrowser/MemoryCards';
import { cleanMemoryText, splitMemoryText, whenBeyond } from '../MemoryBrowser/text';
import { tagText } from '../MemoryBrowser/tags';
import type { MemoryItem } from '../MemoryBrowser/types';
import { useMapMemory } from './useMemoryMap';
import { themeLabel } from './types';
import { Swatch } from './Swatch';
import type { MemoryDetail } from './types';

const PROJECT = 'project:';

/** One group of facts about the memory, in two columns, under a rule. */
function Facts({ children }: { children: ReactNode }) {
  return (
    <dl className="border-border-light grid grid-cols-[6rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2.5 border-t pt-4 text-sm">
      {children}
    </dl>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-text-secondary">{name}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function Detail({
  detail,
  project,
}: {
  detail: MemoryDetail;
  project: { name: string; colour: string } | null;
}) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const projectName =
    project?.name ?? detail.tags.find((tag) => tag.startsWith(PROJECT))?.slice(PROJECT.length);
  const labels = detail.tags.filter((tag) => !tag.startsWith(PROJECT));
  const saved = detail.provenance.kind === 'none' ? null : detail.provenance.retainedAt;
  const parts = splitMemoryText(detail.text);
  const written = whenBeyond(parts.when, detail.at);
  return (
    <>
      <p
        dir="auto"
        data-testid="memory-detail-text"
        className="text-text-primary text-base leading-relaxed text-pretty break-words whitespace-pre-wrap"
      >
        {parts.sentence}
      </p>
      {projectName || detail.theme || labels.length > 0 ? (
        <Facts>
          {projectName ? (
            <Fact name={localize('com_memory_map_detail_project')}>
              <span
                className="inline-flex items-baseline gap-2"
                data-testid="memory-detail-project"
              >
                {project ? <Swatch colour={project.colour} /> : null}
                {cleanMemoryText(projectName)}
              </span>
            </Fact>
          ) : null}
          {detail.theme ? (
            <Fact name={localize('com_memory_map_detail_theme')}>
              {themeLabel(detail.theme.name, localize('com_memory_map_other_theme'))}
            </Fact>
          ) : null}
          {labels.length > 0 ? (
            <Fact name={localize('com_memory_map_detail_labels')}>
              <ul aria-label={localize('com_memory_tags')} className="flex flex-col gap-0.5">
                {labels.map((tag) => (
                  <li key={tag} title={cleanMemoryText(tag)}>
                    {tagText(tag, localize)}
                  </li>
                ))}
              </ul>
            </Fact>
          ) : null}
        </Facts>
      ) : null}
      <Facts>
        {written || detail.at ? (
          <Fact name={localize('com_memory_map_detail_when')}>
            {detail.at ? (
              <time dateTime={detail.at} className="block">
                {formatWhen(detail.at, lang)}
              </time>
            ) : null}
            {written}
          </Fact>
        ) : null}
        {parts.where ? <Fact name={localize('com_memory_fact_where')}>{parts.where}</Fact> : null}
        {parts.involving ? (
          <Fact name={localize('com_memory_fact_involving')}>{parts.involving}</Fact>
        ) : null}
        {parts.why ? <Fact name={localize('com_memory_fact_why')}>{parts.why}</Fact> : null}
        {saved ? (
          <Fact name={localize('com_memory_map_detail_saved')}>
            <time dateTime={saved}>{formatWhen(saved, lang)}</time>
          </Fact>
        ) : null}
        <Fact name={localize('com_memory_map_detail_source')}>
          <ProvenanceLine provenance={detail.provenance} when={false} />
        </Fact>
      </Facts>
      {detail.redacted || detail.invalidated || detail.edited ? (
        <ul
          className="flex flex-wrap gap-2 text-xs font-semibold"
          data-testid="memory-detail-flags"
        >
          {detail.redacted ? (
            <li className="bg-status-warning-subtle text-status-warning rounded-md px-2 py-1">
              {localize('com_memory_flag_redacted')}
            </li>
          ) : null}
          {detail.invalidated ? (
            <li className="bg-surface-tertiary text-text-secondary rounded-md px-2 py-1">
              {localize('com_memory_flag_invalidated')}
            </li>
          ) : null}
          {detail.edited ? (
            <li className="bg-surface-tertiary text-text-secondary rounded-md px-2 py-1">
              {localize('com_memory_flag_edited')}
            </li>
          ) : null}
        </ul>
      ) : null}
    </>
  );
}

/**
 * One memory, in the popup beside its point or in the phone's sheet: its words first, then where it sits (project, theme, labels), then when
 * it happened, when it was saved and from where, then any flag, then what the caller adds (the closest memories). Rimuovi is the list's own:
 * the same menu item, the same confirmation.
 */
export default function MemoryDetailBody({
  id,
  project = null,
  onRemove,
  onClose,
  children,
}: {
  id: string | null;
  project?: { name: string; colour: string } | null;
  onRemove: (item: MemoryItem) => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const localize = useLocalize();
  const query = useMapMemory(id);
  const detail = query.data;
  const words = detail ? splitMemoryText(detail.text).sentence : '';

  let body: ReactNode;
  if (id == null || query.isLoading) {
    body = <Loading label={localize('com_memory_loading')} />;
  } else if (detail == null) {
    body = (
      <p role="alert" className="text-text-secondary text-sm" data-testid="memory-detail-gone">
        {localize(query.isError ? 'com_memory_map_detail_error' : 'com_memory_map_detail_gone')}
      </p>
    );
  } else {
    body = <Detail detail={detail} project={project} />;
  }

  return (
    <article data-testid="memory-detail">
      <header className="border-border-light bg-surface-primary sticky top-0 z-10 flex min-h-13 items-center gap-2 border-b py-1 pr-2 pl-5">
        <h2 className="text-sm font-semibold">{localize('com_memory_map_detail_title')}</h2>
        {detail?.type ? <TypeChip type={detail.type} /> : null}
        <div className="ml-auto flex shrink-0 items-center">
          {detail?.removable ? (
            <RowMenu
              subject={words.slice(0, 40)}
              testId="memory-detail-menu"
              items={[
                {
                  id: 'remove',
                  icon: Trash2,
                  label: localize('com_memory_remove'),
                  destructive: true,
                  onSelect: () => onRemove(detail),
                },
              ]}
            />
          ) : null}
          <Button
            type="button"
            variant="subtle"
            size="icon"
            className="size-11"
            aria-label={localize('com_ui_close')}
            data-testid="memory-detail-close"
            onClick={onClose}
          >
            <X className="size-5" aria-hidden="true" />
          </Button>
        </div>
      </header>
      <div className="flex flex-col gap-4 px-5 pt-4 pb-5">
        {body}
        {children}
      </div>
    </article>
  );
}
