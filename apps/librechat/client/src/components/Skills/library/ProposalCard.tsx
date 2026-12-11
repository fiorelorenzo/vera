import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatAgo } from '~/utils';
import { Callout } from '~/components/TenantSettings/ui';
import { problemText } from '~/components/TenantSettings/useTenantSettings';
import type { Directory } from './directory';
import { actorOf, lineDiff, tabOfTarget } from './model';
import type { Proposal } from './model';
import { byWords } from './words';

const TAB_WORDS: Record<string, TranslationKeys> = {
  profile: 'com_skills_rules_tab_profile',
  rules: 'com_skills_rules_tab_rules',
  writing: 'com_skills_rules_tab_writing',
};

/** Which text a proposal changes, in the words of its tab: "Rules", "Who you are", "Notes of devbox". */
export function targetWords(
  localize: ReturnType<typeof useLocalize>,
  target: string,
  directory: Directory,
): string {
  const tab = tabOfTarget(target);
  if (tab.startsWith('machine:')) {
    return localize('com_skills_rules_notes_of', {
      machine: directory.machineName(tab.slice('machine:'.length)),
    });
  }
  return TAB_WORDS[tab] ? localize(TAB_WORDS[tab]) : target;
}

const SIGN = { same: ' ', del: '−', add: '+' } as const;

/**
 * An agent's proposal to change the always-on text: who proposed it and when, which text, the reason in the agent's words, the change as
 * a line diff (what goes, what comes), and the person's yes ("Applica") or no ("Rifiuta"). A yes is applied only if the text it replaces
 * is still in the file exactly once; when it is not, the service says so and this card shows it.
 */
export function ProposalCard({
  proposal,
  directory,
  canDecide,
  busy,
  error,
  onDecide,
}: {
  proposal: Proposal;
  directory: Directory;
  canDecide: boolean;
  busy: boolean;
  error: unknown;
  onDecide: (decision: 'approve' | 'refuse') => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  const diff = useMemo(
    () => lineDiff(proposal.before, proposal.after),
    [proposal.before, proposal.after],
  );
  const by = byWords(localize, actorOf(proposal.by), directory);

  return (
    <article
      className="border-border-light rounded-lg border p-3"
      aria-label={localize('com_skills_proposal_label', {
        target: targetWords(localize, proposal.target, directory),
      })}
    >
      <p className="text-text-secondary text-xs">
        {localize('com_skills_proposal_meta', {
          by,
          when: formatAgo(proposal.createdAt, lang),
          target: targetWords(localize, proposal.target, directory),
        })}
      </p>
      {proposal.why ? (
        <p className="text-text-primary mt-2 text-sm break-words">
          {localize('com_skills_why_quoted', { why: proposal.why })}
        </p>
      ) : null}
      <div
        role="group"
        aria-label={localize('com_skills_proposal_diff')}
        className="border-border-light mt-3 overflow-x-auto rounded-md border font-mono text-xs"
      >
        {diff.map((line, index) => (
          <div
            key={`${index}:${line.kind}`}
            data-diff={line.kind}
            className={cn(
              'text-text-primary flex gap-2 px-2 py-0.5 whitespace-pre',
              line.kind === 'del' && 'bg-status-error-subtle',
              line.kind === 'add' && 'bg-status-success-subtle',
              line.kind === 'same' && 'text-text-secondary',
            )}
          >
            <span aria-hidden="true">{SIGN[line.kind]}</span>
            <span className="sr-only">
              {localize(`com_skills_diff_${line.kind}` as TranslationKeys)}
            </span>
            <span>{line.text}</span>
          </div>
        ))}
      </div>
      {error ? (
        <div className="mt-3">
          <Callout tone="error">
            {problemText(error) || localize('com_skills_proposal_failed')}
          </Callout>
        </div>
      ) : null}
      {canDecide ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            type="button"
            className="min-h-11"
            disabled={busy}
            onClick={() => onDecide('approve')}
          >
            {localize('com_skills_proposal_apply')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={busy}
            onClick={() => onDecide('refuse')}
          >
            {localize('com_skills_proposal_refuse')}
          </Button>
        </div>
      ) : null}
    </article>
  );
}
