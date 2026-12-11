import { EmptyState } from '@librechat/client';
import { Monitor } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { MachineRow } from '~/components/Connections/machines/MachineRow';
import { AreaIntro, AreaLoading, Callout } from '../ui';
import { Grid } from '../models/Grid';
import { PersonFilter, usePersonFilter } from '../PersonFilter';
import { PersonCell } from '../PersonMark';
import { useAllMachines } from '../useAllMachines';
import { usePeopleProfiles } from '../usePeople';
import type { AreaProps } from './types';

/** The head's relay path, for the manual blocks of a machine's details: this list has no details, so it only fills the row's prop. */
const RELAY = '/api/machines/remote';
const NO_RULES = { openProposals: null, currentRevision: null };

/**
 * Everyone's machines (LOR-932): where each person's coding agents run, with the person it belongs to, its state and last sync, the agents it found, what it
 * receives and its client's version, and a filter by person as the Browsers and Repositories tabs have (LOR-943). Read only: a machine is its person's to name,
 * disconnect and read (the Connections page), so an administrator sees that it exists and whether it is alive, never what it holds or wrote.
 */
export default function Machines({ lang }: AreaProps) {
  const localize = useLocalize();
  const machines = useAllMachines(true);
  const people = usePeopleProfiles(true);
  const list = machines.data?.machines ?? [];
  const counts = new Map<string, number>();
  /** Each owner as the machine list names them, over what the people list says. */
  const owners: Record<string, { name: string | null; avatar: string | null }> = {};
  for (const machine of list) {
    if (machine.owner) {
      const email = machine.owner.email.toLowerCase();
      counts.set(email, (counts.get(email) ?? 0) + 1);
      owners[email] = { name: machine.owner.name, avatar: machine.owner.avatar };
    }
  }
  const filter = usePersonFilter(counts);
  if (machines.isLoading) {
    return <AreaLoading />;
  }
  const intro = (
    <AreaIntro
      title={localize('com_tenant_settings_area_machines')}
      text={localize('com_tenant_settings_machines_intro')}
    />
  );
  if (machines.isError || !machines.data) {
    return (
      <>
        {intro}
        <Callout tone="error">{localize('com_tenant_settings_machines_unavailable')}</Callout>
      </>
    );
  }
  if (list.length === 0) {
    return (
      <>
        {intro}
        <EmptyState
          icon={Monitor}
          title={localize('com_tenant_settings_machines_empty_title')}
          description={localize('com_tenant_settings_machines_empty')}
        />
      </>
    );
  }
  const shown =
    filter.person === ''
      ? list
      : list.filter((machine) => machine.owner?.email.toLowerCase() === filter.person);
  return (
    <>
      {intro}
      {filter.offered ? (
        <PersonFilter
          label={localize('com_tenant_settings_machines_filter')}
          all={localize('com_tenant_settings_filter_all', { count: list.length })}
          counts={counts}
          person={filter.person}
          onChange={filter.setPerson}
          profiles={{ ...people, ...owners }}
        />
      ) : null}
      <Grid
        label={localize('com_tenant_settings_area_machines')}
        columns="machinesAll"
        testId="machines-all-grid"
        headers={[
          { id: 'machine', label: localize('com_machines_col_machine') },
          { id: 'owner', label: localize('com_tenant_settings_browsers_owner') },
          { id: 'state', label: localize('com_machines_col_state') },
          { id: 'agents', label: localize('com_machines_col_agents') },
          { id: 'receives', label: localize('com_machines_receives') },
          { id: 'client', label: localize('com_machines_client') },
        ]}
      >
        {shown.map((machine) => (
          <MachineRow
            key={`${machine.owner?.email ?? 'nobody'}-${machine.id}`}
            machine={machine}
            lang={lang}
            relay={RELAY}
            rules={NO_RULES}
            open={false}
            onToggle={() => undefined}
            owner={
              machine.owner ? (
                <PersonCell
                  email={machine.owner.email}
                  profiles={{
                    ...people,
                    [machine.owner.email.toLowerCase()]: {
                      name: machine.owner.name,
                      avatar: machine.owner.avatar,
                    },
                  }}
                />
              ) : null
            }
          />
        ))}
      </Grid>
    </>
  );
}
