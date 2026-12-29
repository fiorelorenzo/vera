/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * What the Agents page shows beside the list for an agent of one's own: a new one, a copy of one, or one being changed, with
 * a chat, a copy and its end once it is saved.
 */
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Copy, Trash2 } from 'lucide-react';
import { Button } from '@librechat/client';
import type { OldAgent, OwnAgent } from '~/data-provider';
import AgentSheet, { EMPTY_FIELDS, fieldsOf } from './AgentSheet';
import { keptSheet, sheetKey, trialKey } from './sheetStorage';
import { useAgentCopyQuery } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import DeleteAgentDialog from './DeleteAgentDialog';
import { OldAgentOffer } from './OldAgents';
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
  /* Words already typed in this tab are not asked for again: the sheet holds what they started from. */
  const [kept] = useState(() => keptSheet(key) != null);
  const copy = useAgentCopyQuery(kept ? null : from);

  if (kept) {
    return <AgentSheet storageKey={key} initial={EMPTY_FIELDS} filledFrom={from} />;
  }
  if (copy.data) {
    const source = agents.find((agent) => agent.id === from);
    return (
      <AgentSheet
        storageKey={key}
        initial={fieldsOf(copy.data.draft)}
        filledFrom={from}
        without={copy.data.without}
        unchecked={copy.data.unchecked}
        asking={copy.data.asking}
        notCopied={copy.data.dropped.map(
          (server) => source?.lost?.find((each) => each.server === server)?.label ?? server,
        )}
      />
    );
  }
  if (copy.isError) {
    return (
      <div role="alert" className="flex flex-col items-start gap-3 p-4 md:p-6">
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
  return (
    <div className="p-4 md:p-6">
      <Loading label={localize('com_ui_loading')} />
    </div>
  );
}

export function EditAgentPane({
  agent,
  justSaved,
  madeFrom,
}: {
  agent: OwnAgent;
  justSaved?: { dropped: string[] };
  /** The old builder's agent this one was just made from, still there. */
  madeFrom?: OldAgent;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { user } = useAuthContext();
  const [deleting, setDeleting] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const key = sheetKey(user?.id, agent.id);

  return (
    <>
      <AgentSheet
        key={key}
        storageKey={key}
        agent={agent}
        initial={fieldsOf(agent)}
        justSaved={justSaved}
        savedExtra={madeFrom && <OldAgentOffer agent={madeFrom} />}
        menuRef={trigger}
        menuItems={[
          {
            id: 'duplicate',
            label: localize('com_ui_duplicate'),
            icon: <Copy aria-hidden="true" />,
            onClick: () => {
              /* A press asks for a copy of it as it is now. */
              sessionStorage.removeItem(sheetKey(user?.id, `from:${agent.id}`));
              navigate(`/agents/new?from=${agent.id}`);
            },
          },
          {
            id: 'delete',
            label: localize('com_ui_delete'),
            icon: <Trash2 aria-hidden="true" />,
            onClick: () => setDeleting(true),
          },
        ]}
      />
      <DeleteAgentDialog
        agent={agent}
        open={deleting}
        onOpenChange={setDeleting}
        triggerRef={trigger}
        onDeleted={() => {
          sessionStorage.removeItem(key);
          sessionStorage.removeItem(trialKey(key));
          sessionStorage.removeItem(sheetKey(user?.id, `from:${agent.id}`));
        }}
      />
    </>
  );
}
