import { useLocalize } from '~/hooks';
import { Block } from '../ui';

/** What Vera's own checks do with a connector's tools, from what it was last listed with. */
export type ConnectorToolUse =
  | { public: true }
  | { listed: false }
  | { used: number; writes: number; unheld: number; undeclared: number; unaccepted: number };

const REASONS = [
  ['writes', 'com_tenant_settings_tool_use_writes'],
  ['undeclared', 'com_tenant_settings_tool_use_undeclared'],
  ['unaccepted', 'com_tenant_settings_tool_use_unaccepted'],
  ['unheld', 'com_tenant_settings_tool_use_unheld'],
] as const;

function Use({ use }: { use: ConnectorToolUse }) {
  const t = useLocalize();
  if ('public' in use) {
    return <p className="text-text-secondary">{t('com_tenant_settings_tool_use_public')}</p>;
  }
  if ('listed' in use) {
    return <p className="text-text-secondary">{t('com_tenant_settings_tool_use_unlisted')}</p>;
  }
  const total = REASONS.reduce((sum, [reason]) => sum + use[reason], use.used);
  return (
    <>
      <p>{t('com_tenant_settings_tool_use_used', { 0: String(use.used), 1: String(total) })}</p>
      {REASONS.filter(([reason]) => use[reason] > 0).map(([reason, key]) => (
        <p key={reason} className="text-text-secondary">
          {t(key, { 0: String(use[reason]) })}
        </p>
      ))}
    </>
  );
}

/** Per connector, how many tools Vera's checks use and why they skip the others. Information only: there is nothing to set here. */
export function ToolUse({
  use,
  titleOf,
}: {
  use: Record<string, ConnectorToolUse>;
  titleOf: (server: string) => string;
}) {
  const t = useLocalize();
  const names = Object.keys(use);
  if (names.length === 0) {
    return null;
  }
  return (
    <Block
      title={t('com_tenant_settings_tool_use_title')}
      help={t('com_tenant_settings_tool_use_help')}
    >
      <ul className="divide-border-light divide-y text-sm">
        {names.map((server) => (
          <li key={server} data-testid={`tool-use-${server}`} className="py-2">
            <p className="font-medium">{titleOf(server)}</p>
            <Use use={use[server]} />
          </li>
        ))}
      </ul>
    </Block>
  );
}
