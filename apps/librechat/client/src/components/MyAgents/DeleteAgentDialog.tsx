/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The question before an agent is deleted: what goes with it and what stays.
 */
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Button,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  useToastContext,
} from '@librechat/client';
import type { ComponentProps } from 'react';
import type { OwnAgent } from '~/data-provider';
import { deleteOldAgent, deleteOwnAgent, refreshOwnAgents } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

export default function DeleteAgentDialog({
  agent,
  open,
  onOpenChange,
  triggerRef,
  onDeleted,
  old = false,
}: {
  agent: Pick<OwnAgent, 'id' | 'name'> & { others?: number };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: ComponentProps<typeof OGDialog>['triggerRef'];
  /** What this tab kept of the agent's sheet goes too. */
  onDeleted: () => void;
  /** One of the old builder's: its chats stay, and the page stays where it is. */
  old?: boolean;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const client = useQueryClient();
  const { showToast } = useToastContext();
  const deleted = () => {
    onDeleted();
    if (!old) {
      navigate('/agents', { replace: true, state: { deleted: true } });
    }
    showToast({ message: localize('com_own_agents_deleted'), status: 'success' });
    return refreshOwnAgents(client);
  };
  const remove = useMutation(() => (old ? deleteOldAgent : deleteOwnAgent)(agent.id), {
    onSuccess: deleted,
    onError: (failure: { response?: { data?: { code?: string } } }) => {
      /* Deleted elsewhere already: what they asked for is so. */
      if (failure.response?.data?.code === 'not_found') {
        return deleted();
      }
      showToast({
        message: localize('com_own_agents_delete_failed'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
    },
  });

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent className="w-11/12 max-w-md" showCloseButton={false}>
        <OGDialogHeader>
          <OGDialogTitle>
            {localize('com_own_agents_delete_title', { name: agent.name })}
          </OGDialogTitle>
        </OGDialogHeader>
        {old ? (
          <div className="text-text-secondary flex flex-col gap-2 text-sm">
            <p>{localize('com_own_agents_old_delete_text')}</p>
            {agent.others ? (
              <p className="text-status-warning">
                {localize('com_own_agents_old_delete_others', { count: agent.others })}
              </p>
            ) : null}
          </div>
        ) : (
          <dl className="border-border-medium divide-border-medium divide-y border-y text-sm">
            {(
              [
                ['com_own_agents_delete_goes', 'com_own_agents_delete_goes_text'],
                ['com_own_agents_delete_stays', 'com_own_agents_delete_stays_text'],
              ] as const
            ).map(([term, text]) => (
              <div key={term} className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-3 py-2">
                <dt className="font-medium">{localize(term)}</dt>
                <dd className="text-text-secondary">{localize(text)}</dd>
              </div>
            ))}
          </dl>
        )}
        <div className="flex justify-end gap-3 pt-4">
          <OGDialogClose asChild>
            <Button variant="outline" className="min-h-11">
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            variant="destructive"
            className="min-h-11"
            disabled={remove.isLoading}
            onClick={() => remove.mutate()}
          >
            {localize('com_ui_delete')}
          </Button>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
