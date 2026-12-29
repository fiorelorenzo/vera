/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents made with the old builder").
 *
 * The agents the person made with the old builder: each can be brought into a new sheet, or deleted unless a role uses it.
 */
import { useId, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { useNavigate } from 'react-router-dom';
import { Ellipsis, Trash2 } from 'lucide-react';
import { Button, DropdownPopup } from '@librechat/client';
import type { OldAgent } from '~/data-provider';
import DeleteAgentDialog from './DeleteAgentDialog';
import { sheetKey } from './sheetStorage';
import { useAuthContext, useLocalize } from '~/hooks';

function OldAgentRow({ agent }: { agent: OldAgent }) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { user } = useAuthContext();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  /* A press asks for a new sheet filled from it as it is now. */
  const bring = () => {
    sessionStorage.removeItem(sheetKey(user?.id, `from:${agent.id}`));
    navigate(`/agents/new?from=${encodeURIComponent(agent.id)}`);
  };
  return (
    <div data-testid="old-agent" className="px-2 py-1.5">
      <div className="flex min-h-11 items-center gap-1">
        <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
          {agent.name}
        </span>
        {agent.byRole ? null : (
          <DropdownPopup
            menuId={menuId}
            isOpen={open}
            setIsOpen={setOpen}
            portal
            items={[
              {
                id: 'delete',
                label: localize('com_ui_delete'),
                icon: <Trash2 aria-hidden="true" />,
                onClick: () => setDeleting(true),
              },
            ]}
            trigger={
              <Ariakit.MenuButton
                ref={trigger}
                aria-label={localize('com_own_agents_old_menu', { name: agent.name })}
                className="text-text-secondary hover:bg-surface-hover flex size-11 shrink-0 items-center justify-center rounded-lg"
              >
                <Ellipsis aria-hidden="true" className="size-4" />
              </Ariakit.MenuButton>
            }
          />
        )}
      </div>
      {agent.byRole ? (
        <p className="text-text-secondary mb-1 text-xs">
          {localize('com_own_agents_old_shared_role')}
        </p>
      ) : null}
      <Button type="button" variant="outline" className="min-h-11" onClick={bring}>
        {localize('com_own_agents_old_bring')}
      </Button>
      <DeleteAgentDialog
        old
        agent={agent}
        open={deleting}
        onOpenChange={setDeleting}
        triggerRef={trigger}
        onDeleted={() => setDeleting(false)}
      />
    </div>
  );
}

export default function OldAgents({ agents }: { agents: OldAgent[] }) {
  return agents.map((agent) => <OldAgentRow key={agent.id} agent={agent} />);
}

/** After a copy of it was saved: the old one is still there, and may go. */
export function OldAgentOffer({ agent }: { agent: OldAgent }) {
  const localize = useLocalize();
  const [deleting, setDeleting] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (agent.byRole) {
    return null;
  }
  return (
    <div className="mt-2 flex flex-col items-start gap-2">
      <p className="text-text-secondary text-sm">
        {localize('com_own_agents_old_offer', { name: agent.name })}
      </p>
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        className="min-h-11"
        onClick={() => setDeleting(true)}
      >
        {localize('com_own_agents_old_delete', { name: agent.name })}
      </Button>
      <DeleteAgentDialog
        old
        agent={agent}
        open={deleting}
        onOpenChange={setDeleting}
        triggerRef={trigger}
        onDeleted={() => setDeleting(false)}
      />
    </div>
  );
}
