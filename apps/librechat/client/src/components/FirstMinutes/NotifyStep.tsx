/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The last screen: when she may call, what the browser says of notifications on this device, and, where the installation runs
 * her rounds, whether she may prepare things on her own.
 */
import { useId } from 'react';
import { Button, StatusBadge } from '@librechat/client';
import { Bell, CircleCheck, TriangleAlert } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import InitiativeSwitch from '~/components/Nav/SettingsTabs/Account/InitiativeSwitch';
import { HomeScreenSteps } from '~/components/TenantSettings/person/DeviceReach';
import { useAuthContext, useLocalize } from '~/hooks';
import useDeviceReach from '~/hooks/useDeviceReach';
import Title from './Title';

const WHAT: Array<[TranslationKeys, TranslationKeys]> = [
  ['com_welcome_notify_yes', 'com_welcome_notify_yes_text'],
  ['com_welcome_notify_ready', 'com_welcome_notify_ready_text'],
];

/** The notification permission of this device, read from the browser, with the one action that fits it. */
function Reach() {
  const localize = useLocalize();
  const { token } = useAuthContext();
  const reach = useDeviceReach(token);

  return (
    <div className="flex flex-col items-start gap-3" data-testid="reach" data-state={reach.state}>
      {reach.state === 'default' || reach.state === 'asking' ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={reach.state === 'asking'}
          onClick={() => void reach.ask()}
        >
          <Bell aria-hidden="true" className="size-4" />
          {localize('com_welcome_notify_on')}
        </Button>
      ) : null}
      {reach.state === 'granted' ? (
        <StatusBadge
          tone="success"
          icon={CircleCheck}
          label={localize('com_settings_reach_granted')}
        />
      ) : null}
      {reach.state === 'denied' ? (
        <>
          <StatusBadge
            tone="warning"
            icon={TriangleAlert}
            label={localize('com_settings_reach_denied')}
          />
          <p className="text-text-secondary text-sm">
            {localize('com_settings_reach_denied_text')}
          </p>
        </>
      ) : null}
      {reach.state === 'unsupported' ? (
        <p className="text-text-secondary text-sm">
          {localize('com_settings_reach_unsupported_text')}
        </p>
      ) : null}
      {reach.state === 'needs-install' ? (
        <div className="border-border-light bg-surface-secondary w-full rounded-lg border p-3">
          <p className="mb-2 text-sm">{localize('com_welcome_notify_iphone')}</p>
          <HomeScreenSteps />
        </div>
      ) : null}
    </div>
  );
}

export default function NotifyStep({ rounds }: { rounds: boolean }) {
  const localize = useLocalize();
  const headingId = useId();
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-5">
      <Title
        id={headingId}
        title={localize('com_welcome_notify_title')}
        text={localize('com_welcome_notify_text')}
      />
      <ul className="border-border-light divide-border-light divide-y border-y">
        {WHAT.map(([title, text]) => (
          <li key={title} className="py-3">
            <p className="text-sm font-medium">{localize(title)}</p>
            <p className="text-text-secondary text-xs">{localize(text)}</p>
          </li>
        ))}
      </ul>
      <Reach />
      {rounds ? (
        <div className="border-border-light border-t pt-4">
          <InitiativeSwitch
            title="com_welcome_rounds_title"
            description="com_welcome_rounds_text"
          />
        </div>
      ) : null}
    </div>
  );
}
