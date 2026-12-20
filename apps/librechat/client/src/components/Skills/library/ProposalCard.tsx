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
import type { Proposal, TextProposal, ToolProposal } from './model';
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

type CardProps<P extends Proposal> = {
  proposal: P;
  directory: Directory;
  canDecide: boolean;
  busy: boolean;
  error: unknown;
  onDecide: (decision: 'approve' | 'refuse') => void;
};

/** A proposal as its own card: the learner's tool fix names a file and a patch, every other proposal changes the always-on text. */
export function ProposalCard(props: CardProps<Proposal>) {
  const { proposal } = props;
  return proposal.kind === 'tool' ? (
    <ToolFixCard {...props} proposal={proposal} />
  ) : (
    <TextProposalCard {...props} proposal={proposal} />
  );
}

/**
 * The learner's proposal to fix a tool a voice had to patch by hand: who proposed it and when, for which voice, the file, what the run
 * patched (quoted from the conversation) and the change to make. Nothing is applied by a yes ("L'ho cambiato"): the file is not in the
 * library, so the person changes it, or asks the voice to, and the answer only records that they saw it.
 */
function ToolFixCard({
  proposal,
  directory,
  canDecide,
  busy,
  error,
  onDecide,
}: CardProps<ToolProposal>) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  const by = byWords(localize, actorOf(proposal.by), directory);

  return (
    <article
      className="border-border-light rounded-lg border p-3"
      aria-label={localize('com_skills_tool_fix_label', { file: proposal.file })}
    >
      <p className="text-text-secondary text-xs">
        {localize('com_skills_tool_fix_meta', {
          by,
          when: formatAgo(proposal.createdAt, lang),
          voice: directory.voiceName(proposal.voice),
        })}
      </p>
      <p className="text-text-primary mt-2 font-mono text-sm break-all">{proposal.file}</p>
      <h4 className="text-text-secondary mt-3 text-xs">{localize('com_skills_tool_fix_patch')}</h4>
      <pre className="border-border-light text-text-primary mt-1 overflow-x-auto rounded-md border p-2 font-mono text-xs whitespace-pre-wrap">
        {proposal.patch}
      </pre>
      <h4 className="text-text-secondary mt-3 text-xs">{localize('com_skills_tool_fix_change')}</h4>
      <p className="text-text-primary mt-1 max-w-prose text-sm break-words">{proposal.change}</p>
      <p className="text-text-secondary mt-3 max-w-prose text-xs">
        {localize('com_skills_tool_fix_note')}
      </p>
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
            {localize('com_skills_tool_fix_done')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={busy}
            onClick={() => onDecide('refuse')}
          >
            {localize('com_skills_tool_fix_dismiss')}
          </Button>
        </div>
      ) : null}
    </article>
  );
}

/**
 * An agent's proposal to change the always-on text: who proposed it and when, which text, the reason in the agent's words, the change as
 * a line diff (what goes, what comes), and the person's yes ("Applica") or no ("Rifiuta"). A yes is applied only if the text it replaces
 * is still in the file exactly once; when it is not, the service says so and this card shows it.
 */
function TextProposalCard({
  proposal,
  directory,
  canDecide,
  busy,
  error,
  onDecide,
}: CardProps<TextProposal>) {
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
