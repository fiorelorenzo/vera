/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * What the Agents page shows beside the list for an agent of one's own: a new one, a copy of one, or one being changed, with
 * a chat, a copy and its end once it is saved.
 */
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@librechat/client';
import type { OwnAgent } from '~/data-provider';
import AgentSheet, { EMPTY_FIELDS, fieldsOf, keptSheet, sheetKey } from './AgentSheet';
import { useAgentCopyQuery } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import DeleteAgentDialog from './DeleteAgentDialog';
import { ownVoiceId } from '~/utils/ownAgents';
import { Loading } from '~/components/Loading';

export function NewAgentPane() {
  const { user } = useAuthContext();
  const key = sheetKey(user?.id, 'new');
  return <AgentSheet key={key} storageKey={key} initial={EMPTY_FIELDS} />;
}

/** A sheet filled with a copy of `from`, which the head names. */
export function CopyAgentPane({ from, agents }: { from: string; agents: OwnAgent[] }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const key = sheetKey(user?.id, `from:${from}`);
  /* Words already typed in this tab are not asked for again. */
  const [kept] = useState(() => keptSheet(key, '') != null);
  const copy = useAgentCopyQuery(kept ? null : from);

  if (kept) {
    return <AgentSheet storageKey={key} initial={EMPTY_FIELDS} />;
  }
  if (copy.data) {
    const source = agents.find((agent) => agent.id === from);
    return (
      <AgentSheet
        storageKey={key}
        initial={fieldsOf(copy.data.draft)}
        notCopied={copy.data.dropped.map(
          (server) => source?.lost?.find((each) => each.server === server)?.label ?? server,
        )}
      />
    );
  }
  if (copy.isError) {
    return (
      <div role="alert" className="flex flex-col items-start gap-3">
        <h2 data-sheet-heading="" tabIndex={-1} className="text-base font-semibold">
          {localize('com_own_agents_copy_failed')}
        </h2>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={() => void copy.refetch()}
        >
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  }
  return <Loading label={localize('com_ui_loading')} />;
}

export function EditAgentPane({
  agent,
  justSaved,
}: {
  agent: OwnAgent;
  justSaved?: { dropped: string[] };
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { user } = useAuthContext();
  const [deleting, setDeleting] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const key = sheetKey(user?.id, agent.id);
  const lost = agent.lost ?? [];

  return (
    <>
      {lost.length > 0 ? (
        <ul
          role="status"
          className="border-border-medium text-status-warning my-3 flex flex-col gap-1 rounded-lg border px-4 py-3 text-sm"
        >
          {lost.map(({ server, notice }) => (
            <li key={server}>{notice}</li>
          ))}
        </ul>
      ) : null}
      <AgentSheet
        key={key}
        storageKey={key}
        agent={agent}
        initial={fieldsOf(agent)}
        justSaved={justSaved}
        actions={(saved) => (
          <>
            {saved ? null : (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => navigate(`/c/new?spec=${ownVoiceId(agent.id)}`)}
              >
                {localize('com_own_agents_talk')}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => {
                /* A press asks for a copy of it as it is now. */
                sessionStorage.removeItem(sheetKey(user?.id, `from:${agent.id}`));
                navigate(`/agents/new?from=${agent.id}`);
              }}
            >
              {localize('com_ui_duplicate')}
            </Button>
            <Button
              ref={trigger}
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => setDeleting(true)}
            >
              {localize('com_ui_delete')}
            </Button>
          </>
        )}
      />
      <DeleteAgentDialog
        agent={agent}
        open={deleting}
        onOpenChange={setDeleting}
        triggerRef={trigger}
        onDeleted={() => sessionStorage.removeItem(key)}
      />
    </>
  );
}
