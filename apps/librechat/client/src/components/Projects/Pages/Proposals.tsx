import { Link } from 'react-router-dom';
import { Button, useToastContext } from '@librechat/client';
import { useProjectProposalsQuery, useDecideProjectProposal } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { pageTitle } from './tree';
import { useLocalize } from '~/hooks';
import useWho from './useWho';

/** What voices proposed and waits for the person's yes: nothing changes until then. Renders nothing when nothing waits. */
export default function Proposals({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const { voiceName } = useWho();
  const { showToast } = useToastContext();
  const { data } = useProjectProposalsQuery(projectId);
  const decide = useDecideProjectProposal(projectId);
  const proposals = data?.proposals ?? [];

  if (proposals.length === 0) {
    return null;
  }
  const answer = (proposal: string, accept: boolean) =>
    decide.mutate(
      { proposal, accept },
      {
        onError: () =>
          showToast({
            message: localize('com_ui_project_proposal_stale'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          }),
      },
    );

  return (
    <ul className="flex flex-col gap-2" aria-label={localize('com_ui_project_proposals')}>
      {proposals.map((proposal) => (
        <li
          key={proposal.id}
          className="border-border-medium bg-surface-secondary rounded-lg border p-3 text-sm"
        >
          {proposal.kind === 'entry' ? (
            <>
              <p className="text-text-primary font-semibold">
                {localize('com_ui_project_entry_for', { page: pageTitle(proposal.path, localize) })}
              </p>
              <p className="text-text-primary mt-1 wrap-anywhere">
                {proposal.date}: {proposal.entry}
              </p>
              <blockquote className="border-border-medium text-text-secondary mt-1 border-s-2 ps-2 text-xs wrap-anywhere">
                {proposal.quote}
              </blockquote>
              {proposal.actor.chat ? (
                <Link
                  className="text-text-secondary mt-1 inline-block text-xs underline"
                  to={`/c/${proposal.actor.chat}`}
                >
                  {localize('com_ui_project_from_chat')}
                </Link>
              ) : null}
            </>
          ) : (
            <>
              <p className="text-text-primary font-semibold">
                {localize('com_ui_project_proposal_for', {
                  page: pageTitle(proposal.path, localize),
                  who: proposal.actor.voice
                    ? voiceName(proposal.actor.voice)
                    : (proposal.actor.machine ?? ''),
                })}
              </p>
              <p className="text-text-secondary mt-1 wrap-anywhere">{proposal.reason}</p>
              <details className="mt-1">
                <summary className="text-text-secondary cursor-pointer text-xs">
                  {localize('com_ui_project_proposal_text')}
                </summary>
                <pre className="text-text-primary mt-1 max-h-60 overflow-auto text-xs whitespace-pre-wrap">
                  {proposal.content}
                </pre>
              </details>
            </>
          )}
          <div className="mt-2 flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="submit"
              disabled={decide.isLoading}
              onClick={() => answer(proposal.id, true)}
            >
              {localize('com_ui_project_accept')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={decide.isLoading}
              onClick={() => answer(proposal.id, false)}
            >
              {localize('com_ui_project_discard')}
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}
