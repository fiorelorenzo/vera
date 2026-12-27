import { BellOff, CircleCheck, Clock, Smartphone, TriangleAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import type { StatusTone } from '@librechat/client';
import useDeviceReach from '~/hooks/useDeviceReach';
import type { ReachState } from '~/hooks/useDeviceReach';
import { useAuthContext, useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Block, card } from '../ui';

const LOOK: Record<ReachState, { tone: StatusTone; icon: LucideIcon; label: TranslationKeys }> = {
  unsupported: { tone: 'neutral', icon: BellOff, label: 'com_settings_reach_unsupported' },
  'needs-install': { tone: 'info', icon: Smartphone, label: 'com_settings_reach_needs_install' },
  default: { tone: 'neutral', icon: BellOff, label: 'com_settings_reach_default' },
  asking: { tone: 'info', icon: Clock, label: 'com_settings_reach_asking' },
  granted: { tone: 'success', icon: CircleCheck, label: 'com_settings_reach_granted' },
  denied: { tone: 'warning', icon: TriangleAlert, label: 'com_settings_reach_denied' },
};

const TEXT: Record<ReachState, TranslationKeys> = {
  unsupported: 'com_settings_reach_unsupported_text',
  'needs-install': 'com_settings_reach_needs_install_text',
  default: 'com_settings_reach_reason',
  asking: 'com_settings_reach_asking_text',
  granted: 'com_settings_reach_reason',
  denied: 'com_settings_reach_denied_text',
};

const row = 'flex flex-wrap items-center justify-between gap-3 py-3';

function Steps({ keys }: { keys: TranslationKeys[] }) {
  const localize = useLocalize();
  return (
    <ol className="text-text-secondary mt-2 list-decimal space-y-1 pl-5 text-sm">
      {keys.map((key) => (
        <li key={key}>{localize(key)}</li>
      ))}
    </ol>
  );
}

const UNBLOCK: TranslationKeys[] = [
  'com_settings_reach_unblock_1',
  'com_settings_reach_unblock_2',
  'com_settings_reach_unblock_3',
];
const HOME_SCREEN: TranslationKeys[] = [
  'com_settings_reach_home_1',
  'com_settings_reach_home_2',
  'com_settings_reach_home_3',
];

/** How an iPhone or iPad gets the app on its Home screen, the only place its notifications work. */
export function HomeScreenSteps() {
  const localize = useLocalize();
  return (
    <>
      <p className="text-sm font-semibold">{localize('com_settings_reach_home_title')}</p>
      <Steps keys={HOME_SCREEN} />
    </>
  );
}

/**
 * Whether Vera can reach this device and how to install the app, on the person's own account page: the notification permission in words and
 * an icon with the one action that fits it, and the install hint of the platform. Where the browser cannot be asked again (blocked) only the way to
 * unblock is offered.
 */
export default function DeviceReach() {
  const localize = useLocalize();
  const { token } = useAuthContext();
  const reach = useDeviceReach(token);
  const look = LOOK[reach.state];

  const action = (() => {
    switch (reach.state) {
      case 'default':
      case 'asking':
        return (
          <Button
            variant="primary"
            className="min-h-11"
            loading={reach.state === 'asking'}
            onClick={() => void reach.ask()}
          >
            {localize(
              reach.state === 'asking'
                ? 'com_settings_reach_asking_action'
                : 'com_settings_reach_ask',
            )}
          </Button>
        );
      case 'granted':
        return (
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() =>
              void reach.sendTest(
                localize('com_settings_reach_test_title'),
                localize('com_settings_reach_test_body'),
              )
            }
          >
            {localize('com_settings_reach_test')}
          </Button>
        );
      case 'denied':
        return (
          <Button variant="outline" className="min-h-11" onClick={() => window.location.reload()}>
            {localize('com_settings_reach_reload')}
          </Button>
        );
      default:
        return null;
    }
  })();

  const homeScreen =
    reach.platform === 'ios' && !reach.installed ? (
      <div className={row} data-testid="reach-app" data-state="ios">
        <div className="min-w-0 flex-[1_1_16rem]">
          <HomeScreenSteps />
        </div>
      </div>
    ) : null;
  const appRow =
    reach.platform !== 'ios' && (reach.installed || reach.canInstall) ? (
      <div
        className={row}
        data-testid="reach-app"
        data-state={reach.installed ? 'installed' : 'available'}
      >
        <div className="min-w-0 flex-[1_1_16rem]">
          <p className="text-sm font-semibold">
            {localize(
              reach.installed
                ? 'com_settings_reach_app_installed'
                : 'com_settings_reach_app_not_installed',
            )}
          </p>
          <p className="text-text-secondary mt-0.5 text-sm">
            {localize(
              reach.platform === 'android'
                ? 'com_settings_reach_app_text_phone'
                : 'com_settings_reach_app_text',
            )}
          </p>
        </div>
        {reach.installed ? null : (
          <Button variant="outline" className="min-h-11" onClick={() => void reach.install()}>
            {localize('com_settings_reach_install')}
          </Button>
        )}
      </div>
    ) : null;

  return (
    <div className="mb-8" data-testid="person-reach">
      <Block title={localize('com_settings_reach_title')}>
        <div className={card}>
          <div className={row} data-testid="reach-notifications" data-state={reach.state}>
            <div className="min-w-0 flex-[1_1_16rem]">
              <StatusBadge tone={look.tone} icon={look.icon} label={localize(look.label)} />
              <p className="text-text-secondary mt-1.5 text-sm">{localize(TEXT[reach.state])}</p>
              {reach.state === 'denied' ? <Steps keys={UNBLOCK} /> : null}
            </div>
            {action}
          </div>
          {homeScreen}
          {appRow}
        </div>
      </Block>
    </div>
  );
}
