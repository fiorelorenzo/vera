import { useState } from 'react';
import { Monitor } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import { Callout } from '~/components/TenantSettings/ui';
import { Grid } from '~/components/TenantSettings/models/Grid';
import { HookSettings } from './HookSettings';
import type { GoogleAccount } from './HookSettings';
import { MachineRow } from './MachineRow';
import type { MachinesAnswer } from './model';
import { useNoPermissionText } from '~/hooks/Nav/useTenantSections';

type Props = {
  data: MachinesAnswer | undefined;
  isError: boolean;
  lang: string;
  /** Whether this person's role can give a machine anything: a role that sees neither memory nor skills has nothing to connect. */
  canConnect: boolean;
  /** This person holds no permission to connect a machine. */
  refused?: boolean;
  /** Opens the wizard. */
  onConnect: () => void;
  /** The person's own Google accounts (Vera connector names): the mailboxes the hooks' settings can name. */
  googleAccounts: GoogleAccount[];
};

/**
 * The person's machines: where their coding agents run. A table of them with what each is doing, and a Details row on each. With none, one sentence and the button.
 */
export function MachinesTab({
  data,
  isError,
  lang,
  canConnect,
  refused,
  onConnect,
  googleAccounts,
}: Props) {
  const localize = useLocalize();
  const noPermission = useNoPermissionText();
  const [open, setOpen] = useState<string | null>(null);

  if (isError) {
    return <Callout tone="error">{localize('com_machines_unavailable')}</Callout>;
  }
  if (!data) {
    return <Loading label={localize('com_machines_loading')} />;
  }
  const connect = canConnect ? (
    <Button type="button" className="min-h-11" onClick={onConnect}>
      {localize('com_machines_connect')}
    </Button>
  ) : undefined;

  return (
    <section aria-label={localize('com_machines_title')}>
      <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0 flex-[1_1_16rem]">
          <h3 className="text-base font-semibold">{localize('com_machines_title')}</h3>
          <p className="text-text-secondary mt-0.5 text-sm">{localize('com_machines_help')}</p>
        </div>
        {data.machines.length > 0 ? connect : null}
      </div>
      {data.machines.length === 0 ? (
        <EmptyState
          icon={Monitor}
          description={
            refused
              ? noPermission
              : localize(canConnect ? 'com_machines_empty' : 'com_machines_empty_denied')
          }
          action={connect}
        />
      ) : (
        <Grid
          label={localize('com_machines_title')}
          columns="machines"
          testId="machines-grid"
          headers={[
            { id: 'machine', label: localize('com_machines_col_machine') },
            { id: 'state', label: localize('com_machines_col_state') },
            { id: 'agents', label: localize('com_machines_col_agents') },
            { id: 'receives', label: localize('com_machines_receives') },
            { id: 'actions', label: localize('com_tenant_settings_pool_col_actions') },
          ]}
        >
          {data.machines.map((machine) => (
            <MachineRow
              key={machine.id}
              machine={machine}
              lang={lang}
              relay={data.remotePath}
              rules={data.rules}
              open={open === machine.id}
              onToggle={() => setOpen(open === machine.id ? null : machine.id)}
            />
          ))}
        </Grid>
      )}
      {data.machines.some((machine) => !machine.revokedAt) ? (
        <HookSettings accounts={googleAccounts} />
      ) : null}
    </section>
  );
}
