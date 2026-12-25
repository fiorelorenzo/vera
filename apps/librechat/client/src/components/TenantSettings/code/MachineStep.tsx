import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useLocalize } from '~/hooks';
import { formatWhen } from '~/utils';
import { Block, Callout, card } from '../ui';
import { CopyValue, State } from './blocks';
import { Row } from './parts';
import type { PairedMachine } from './useCodeSetup';

/** The command that lets a paired machine take cards, typed as it is in every language. */
const ENABLE = 'vera code enable';

/** The machines that work the cards: the command to paste on one, and what each last said of itself. */
export default function MachineStep({ machines }: { machines: PairedMachine[] }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const state = ({ online, running, seenAt }: PairedMachine) => {
    if (!online) {
      return seenAt
        ? localize('com_tenant_settings_code_offline_since', {
            when: formatWhen(seenAt, i18n.language),
          })
        : localize('com_tenant_settings_code_waiting');
    }
    if (running === 0) {
      return localize('com_tenant_settings_code_online');
    }
    return localize(
      running === 1
        ? 'com_tenant_settings_code_online_cards_one'
        : 'com_tenant_settings_code_online_cards_other',
      { count: running },
    );
  };
  return (
    <Block
      title={localize('com_tenant_settings_code_machines')}
      help={localize('com_tenant_settings_code_machine_help')}
    >
      <CopyValue label={localize('com_tenant_settings_code_machine_command')} value={ENABLE} />
      {machines.length === 0 ? (
        <Callout tone="info" icon className="mt-3">
          {localize('com_tenant_settings_code_no_machine')}{' '}
          <Link className="underline" to="/settings?area=my-connections">
            {localize('com_tenant_settings_code_open_machines')}
          </Link>
        </Callout>
      ) : (
        <div className={`${card} mt-3`}>
          {machines.map((machine) => (
            <Row
              key={machine.key}
              label={machine.name}
              source={localize('com_tenant_settings_code_paired')}
              problem={
                machine.unable == null
                  ? null
                  : localize('com_tenant_settings_code_unable', { reason: machine.unable })
              }
            >
              <State ok={machine.online && machine.unable == null}>{state(machine)}</State>
            </Row>
          ))}
        </div>
      )}
    </Block>
  );
}
