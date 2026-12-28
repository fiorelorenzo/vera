/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents made with the old builder").
 *
 * One plain notice on the Agents page about the move from the old builder: which of the person's agents came without
 * something, which of somebody else's they no longer have, and which of theirs wait for room. What changed is read once and
 * put away; an agent that waits stays listed until it is brought over or left as it is.
 */
import { useId } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, useToastContext } from '@librechat/client';
import type { ImportedNotice as Notice } from '~/data-provider';
import type { TranslationKeys } from '~/hooks';
import { dismissImported, importOwnAgent, refreshOwnAgents } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

const LOST: Record<string, TranslationKeys> = {
  files: 'com_own_agents_moved_lost_files',
  actions: 'com_own_agents_moved_lost_actions',
  code: 'com_own_agents_moved_lost_code',
  subagents: 'com_own_agents_moved_lost_subagents',
  sharing: 'com_own_agents_moved_lost_sharing',
  tools: 'com_own_agents_moved_lost_tools',
  skills: 'com_own_agents_moved_lost_skills',
  starters: 'com_own_agents_moved_lost_starters',
  instructions: 'com_own_agents_moved_lost_instructions',
  model: 'com_own_agents_moved_lost_model',
};

const CONNECTOR = 'connector:';

export default function ImportedNotice({ notice }: { notice: Notice }) {
  const localize = useLocalize();
  const heading = useId();
  const client = useQueryClient();
  const { showToast } = useToastContext();
  const failed = (message: TranslationKeys) =>
    showToast({
      message: localize(message),
      severity: NotificationSeverity.ERROR,
      showIcon: true,
    });
  const dismiss = useMutation(dismissImported, {
    onSuccess: () => refreshOwnAgents(client),
    onError: () => failed('com_own_agents_moved_failed'),
  });
  const bring = useMutation(importOwnAgent, {
    onSuccess: () => refreshOwnAgents(client),
    onError: (error: { response?: { data?: { code?: string } } }) =>
      failed(
        error.response?.data?.code === 'agent_limit'
          ? 'com_own_agents_moved_full'
          : 'com_own_agents_moved_failed',
      ),
  });
  const { came, shared, waiting, limit } = notice;
  const lostText = (code: string) =>
    code.startsWith(CONNECTOR) ? code.slice(CONNECTOR.length) : localize(LOST[code] ?? LOST.tools);
  const report = came.length + shared.length > 0;

  return (
    <section
      aria-labelledby={heading}
      data-testid="imported-notice"
      className="border-border-medium bg-surface-secondary shrink-0 border-b px-4 py-3 text-sm md:max-h-[50%] md:overflow-y-auto md:px-6"
    >
      <div className="max-w-[45rem]">
        <h2 id={heading} className="font-semibold">
          {localize('com_own_agents_moved_title')}
        </h2>
        {report && (
          <>
            <ul className="text-text-secondary mt-1 flex flex-col gap-1">
              {came.map(({ name, lost }) => (
                <li key={`came-${name}`} className="break-words">
                  {localize('com_own_agents_moved_without', {
                    name,
                    items: lost.map(lostText).join(', '),
                  })}
                </li>
              ))}
              {shared.map(({ name, by }) => (
                <li key={`shared-${name}-${by ?? ''}`} className="break-words">
                  {by
                    ? localize('com_own_agents_moved_shared_by', { name, by })
                    : localize('com_own_agents_moved_shared', { name })}
                </li>
              ))}
            </ul>
            <Button
              type="button"
              variant="outline"
              className="mt-2 min-h-11"
              disabled={dismiss.isLoading}
              onClick={() => dismiss.mutate('notice')}
            >
              {localize('com_own_agents_moved_read')}
            </Button>
          </>
        )}
        {waiting.length > 0 && (
          <div className={report ? 'border-border-medium mt-3 border-t pt-3' : 'mt-1'}>
            <p className="text-text-secondary">
              {localize('com_own_agents_moved_waiting', { limit })}
            </p>
            <ul className="divide-border-light mt-1 flex flex-col divide-y">
              {waiting.map(({ id, name }) => (
                <li key={id} className="flex items-center justify-between gap-3 py-1">
                  <span className="min-w-0 truncate font-medium">{name}</span>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    disabled={bring.isLoading}
                    aria-label={localize('com_own_agents_moved_bring_name', { name })}
                    onClick={() => bring.mutate(id)}
                  >
                    {localize('com_own_agents_moved_bring')}
                  </Button>
                </li>
              ))}
            </ul>
            <Button
              type="button"
              variant="subtle"
              className="mt-1 min-h-11"
              disabled={dismiss.isLoading}
              onClick={() => dismiss.mutate('waiting')}
            >
              {localize('com_own_agents_moved_leave')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
