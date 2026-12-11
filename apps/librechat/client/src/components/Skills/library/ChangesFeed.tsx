import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatAgo } from '~/utils';
import { Callout } from '~/components/TenantSettings/ui';
import { problemText } from '~/components/TenantSettings/useTenantSettings';
import SkillState from '../display/SkillState';
import { useDecide, useUndoCommit } from './api';
import { Chips } from './Chips';
import type { Change } from './changes';
import type { Directory } from './directory';
import { ProposalCard } from './ProposalCard';
import { actorOf } from './model';
import type { Changes } from './useChanges';
import { byWords } from './words';

type Filter = 'all' | 'learner' | 'agent' | 'proposals';

const KIND_WORDS: Record<Change['kind'], TranslationKeys> = {
  create: 'com_skills_change_created',
  edit: 'com_skills_change_changed',
  delete: 'com_skills_change_deleted',
};

/**
 * The Modifiche tab (LOR-1079, answer A): what the learner and the coding agents changed across the skills while the person was not looking, newest
 * first, each with the reason in its own words and an undo (Annulla, or Ripristina for a skill it deleted), and the proposals of the agents with
 * Applica and Rifiuta. What has not been seen is marked, and Segna come viste clears the mark and the count.
 */
export function ChangesFeed({
  state,
  directory,
  canWrite,
  onOpenLearned,
}: {
  state: Changes;
  directory: Directory;
  canWrite: boolean;
  /** The empty state's one action: the learned skills, where such changes would come from. */
  onOpenLearned: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  const [filter, setFilter] = useState<Filter>('all');
  const undo = useUndoCommit();
  const decide = useDecide();
  const { changes, openProposals, seenAt, unseenChanges, markSeen } = state;

  if (state.history.isLoading || state.proposals.isLoading) {
    return (
      <p role="status" className="text-text-secondary py-6 text-sm">
        {localize('com_ui_loading')}
      </p>
    );
  }
  if (state.history.isError) {
    return <Callout tone="error">{localize('com_skills_history_unavailable')}</Callout>;
  }

  const since = seenAt === null ? -Infinity : Date.parse(seenAt);
  const shownChanges = changes.filter((change) => filter === 'all' || filter === change.by);
  const shownProposals = filter === 'all' || filter === 'proposals' ? openProposals : [];
  const empty = shownChanges.length === 0 && shownProposals.length === 0;

  return (
    <div className="flex flex-col gap-4" data-testid="skill-changes">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Chips<Filter>
          label={localize('com_skills_changes_filter_label')}
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: localize('com_skills_changes_all') },
            { value: 'learner', label: localize('com_skills_changes_learner') },
            { value: 'agent', label: localize('com_skills_changes_agent') },
            { value: 'proposals', label: localize('com_skills_changes_proposals') },
          ]}
        />
        {unseenChanges > 0 ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            data-testid="skill-changes-seen"
            onClick={markSeen}
          >
            {localize('com_skills_changes_mark_seen')}
          </Button>
        ) : null}
      </div>

      {undo.isError ? (
        <Callout tone="error">
          {problemText(undo.error) || localize('com_skills_history_undo_failed')}
        </Callout>
      ) : null}

      {empty ? (
        <SkillState
          title={localize('com_skills_changes_empty')}
          actionLabel={localize('com_skills_changes_open_learned')}
          onAction={onOpenLearned}
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {shownProposals.map((proposal) => (
            <li key={proposal.id}>
              <ProposalCard
                proposal={proposal}
                directory={directory}
                canDecide={canWrite}
                busy={decide.isLoading}
                error={decide.variables?.id === proposal.id ? decide.error : null}
                onDecide={(decision) => decide.mutate({ id: proposal.id, decision })}
              />
            </li>
          ))}
          {shownChanges.map((change) => {
            const unseen = !change.undone && Date.parse(change.at) > since;
            const by = byWords(localize, actorOf(change.entry.actor), directory);
            return (
              <li
                key={change.commit}
                data-testid="skill-change"
                data-unseen={unseen ? 'true' : 'false'}
                className={cn(
                  'border-border-light flex flex-col gap-2 rounded-lg border p-3 sm:flex-row sm:items-start',
                  unseen && 'border-l-border-heavy border-l-2',
                )}
              >
                <div className="min-w-0 flex-1">
                  <p className="text-text-secondary text-xs">
                    <time dateTime={change.at}>{formatAgo(change.at, lang)}</time>
                    {by ? ` \u00b7 ${by}` : ''}
                  </p>
                  <p className="text-text-primary mt-0.5 text-sm break-words">
                    <span className="font-medium">{change.name}</span>{' '}
                    <span className="text-text-secondary">{localize(KIND_WORDS[change.kind])}</span>
                  </p>
                  {change.why ? (
                    <p className="text-text-secondary mt-0.5 text-sm break-words">
                      {localize('com_skills_change_why', { why: change.why })}
                    </p>
                  ) : null}
                </div>
                {change.undone ? (
                  <span className="text-text-secondary text-xs">
                    {localize('com_skills_change_undone')}
                  </span>
                ) : null}
                {!change.undone && canWrite ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    disabled={undo.isLoading}
                    data-testid="skill-change-undo"
                    aria-label={localize(
                      change.kind === 'delete'
                        ? 'com_skills_change_restore_label'
                        : 'com_skills_change_undo_label',
                      { name: change.name },
                    )}
                    onClick={() => undo.mutate(change.commit)}
                  >
                    {change.kind === 'delete'
                      ? localize('com_skills_change_restore')
                      : localize('com_skills_history_undo')}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
