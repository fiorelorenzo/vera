import { useId } from 'react';
import { Clock } from 'lucide-react';
import { Switch } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { changedSinceSync, SERVICE_IDS } from './model';
import type { Machine, ServiceId } from './model';
import { useSetMachineServices } from './api';

const SERVICE_WORD = {
  memory: ['com_machines_flag_memory', 'com_machines_service_memory_help'],
  skills: ['com_machines_flag_skills', 'com_machines_service_skills_help'],
  rules: ['com_machines_flag_rules', 'com_machines_service_rules_help'],
  connectors: ['com_machines_flag_connectors', 'com_machines_service_connectors_help'],
  browser: ['com_machines_service_browser', 'com_machines_service_browser_help'],
  secrets: ['com_machines_service_secrets', 'com_machines_service_secrets_help'],
  models: ['com_machines_service_models', 'com_machines_service_models_help'],
  ask: ['com_machines_service_ask', 'com_machines_service_ask_help'],
  artifacts: ['com_machines_service_artifacts', 'com_machines_service_artifacts_help'],
  code: ['com_machines_service_code', 'com_machines_service_code_help'],
} as const satisfies Record<ServiceId, readonly [string, string]>;

function ServiceRow({ machine, service }: { machine: Machine; service: ServiceId }) {
  const localize = useLocalize();
  const set = useSetMachineServices();
  const nameId = useId();
  const [name, help] = SERVICE_WORD[service];
  return (
    <li
      className="flex flex-col gap-1.5 py-2.5"
      data-testid={`machine-service-${machine.id}-${service}`}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <span id={nameId} className="text-text-primary text-sm font-medium">
            {localize(name)}
          </span>
          <p className="text-text-secondary mt-0.5 text-xs">{localize(help)}</p>
        </div>
        <Switch
          aria-labelledby={nameId}
          checked={machine.services?.[service] === true}
          disabled={set.isLoading}
          onCheckedChange={(on) => set.mutate({ id: machine.id, services: { [service]: on } })}
        />
      </div>
      {set.isError ? (
        <p role="alert" className="text-status-error text-xs">
          {localize('com_machines_services_failed')}
        </p>
      ) : null}
    </li>
  );
}

/**
 * What one machine reaches: a switch per service, saved at once and held by Vera from the machine's next call. The machine's own files follow
 * at its next sync, so until it has synced the block says it is waiting.
 */
export function MachineServices({ machine }: { machine: Machine }) {
  const localize = useLocalize();
  return (
    <section aria-label={localize('com_machines_services_title')}>
      <h4 className="mb-0.5 text-sm font-semibold">{localize('com_machines_services_title')}</h4>
      <p className="text-text-secondary text-xs">{localize('com_machines_services_help')}</p>
      {changedSinceSync(machine.servicesChangedAt, machine) ? (
        <p className="text-text-secondary mt-1.5 flex items-center gap-1.5 text-xs font-medium">
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {localize('com_machines_hooks_waiting')}
        </p>
      ) : null}
      <ul className="divide-border-light divide-y">
        {SERVICE_IDS.map((service) => (
          <ServiceRow key={service} machine={machine} service={service} />
        ))}
      </ul>
    </section>
  );
}
