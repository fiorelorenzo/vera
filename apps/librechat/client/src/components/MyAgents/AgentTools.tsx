/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The tools of a sheet: one row for each service the person reaches, with whose account it is and what the agent may do with
 * it, chosen in its menu. Every row starts off; on a sheet Vera prepared, one she turned on says which of the person's words
 * asked for it, and where acting by itself would take a level she did not give, says so. A service the agent has and lost is listed first: it stays on the agent, and works again when it is back,
 * until the person takes it off.
 */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button, Spinner } from '@librechat/client';
import type {
  AgentLevel,
  OwnAgent,
  AgentConnector,
  AskedConnectors,
  ConnectorOption,
} from '~/data-provider';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import LevelMenu from './LevelMenu';

/** The level of each server after `server` is set to `level`, or taken off. */
function withLevel(
  connectors: AgentConnector[],
  server: string,
  level: AgentLevel | null,
): AgentConnector[] {
  if (level == null) {
    return connectors.filter((connector) => connector.server !== server);
  }
  return connectors.some((connector) => connector.server === server)
    ? connectors.map((connector) => (connector.server === server ? { server, level } : connector))
    : [...connectors, { server, level }];
}

export default function AgentTools({
  options,
  failed,
  onRetry,
  chosen,
  lost: gone,
  onChange,
  error,
  asked,
  unchecked,
  asking,
}: {
  /** Services left off because nobody could say what they do. */
  unchecked?: string[];
  /** Services where something that only reads asks first. */
  asking?: string[];
  /** The services the person reaches; undefined while they are read. */
  options: ConnectorOption[] | undefined;
  failed: boolean;
  onRetry: () => void;
  chosen: AgentConnector[];
  /** The services the agent has and lost, by server. */
  lost: Record<string, NonNullable<OwnAgent['lost']>[number]>;
  onChange: (connectors: AgentConnector[]) => void;
  error?: string;
  /** The words that asked for each service Vera turned on. */
  asked?: AskedConnectors;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const errorId = useId();
  const rowId = useId();

  const lost = chosen.filter(
    ({ server }) =>
      Object.hasOwn(gone, server) || options?.some((each) => each.server === server) === false,
  );
  const listed = options?.filter(({ server }) => !lost.some((each) => each.server === server));

  let body: ReactNode;
  if (listed == null && failed) {
    body = (
      <div role="alert" className="flex flex-wrap items-center gap-3">
        <p className="text-text-secondary text-sm">{localize('com_own_agents_tools_failed')}</p>
        <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  } else if (listed == null) {
    body = (
      <p role="status" className="text-text-secondary flex min-h-11 items-center gap-2 text-sm">
        <Spinner className="size-4" />
        {localize('com_own_agents_tools_loading')}
      </p>
    );
  } else if (listed.length === 0 && lost.length === 0) {
    body = <p className="text-text-secondary text-sm">{localize('com_own_agents_tools_none')}</p>;
  } else {
    body = (
      <ul className="divide-border-medium border-border-medium divide-y border-y">
        {lost.map(({ server }) => {
          const name = gone[server]?.label ?? server;
          return (
            <li key={server} data-server={server} className="flex min-h-14 items-center gap-3 py-2">
              <Logo logo={{ kind: 'connector', name: server }} name={name} hue={server} />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium break-words">{name}</span>
                {gone[server]?.signIn ? (
                  <span className="text-status-warning block text-xs">
                    {localize('com_own_agents_reconnect')}{' '}
                    <Link
                      to="/connections"
                      className="text-text-primary inline-flex min-h-6 items-center font-medium underline"
                    >
                      {localize('com_own_agents_reconnect_link')}
                    </Link>
                  </span>
                ) : (
                  <span className="text-status-warning block text-xs">
                    {localize('com_own_agents_tool_gone')}
                  </span>
                )}
              </span>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                aria-label={localize('com_own_agents_remove_tool', { service: name })}
                onClick={() => onChange(withLevel(chosen, server, null))}
              >
                {localize('com_own_agents_remove')}
              </Button>
            </li>
          );
        })}
        {listed.map(({ server, label, mine, levels, missing }) => {
          const whoseId = `${rowId}-${server}-whose`;
          const words = asked?.[server]?.words;
          const needsWrite = asked?.[server]?.needsWrite;
          const askedId = `${rowId}-${server}-asked`;
          return (
            <li key={server} data-server={server} className="flex min-h-14 items-center gap-3 py-2">
              <Logo logo={{ kind: 'connector', name: server }} name={label} hue={server} />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium break-words">{label}</span>
                {unchecked?.includes(server) ? (
                  <span className="text-status-warning block text-xs">
                    {localize('com_own_agents_old_unchecked')}
                  </span>
                ) : null}
                {asking?.includes(server) ? (
                  <span className="text-status-warning block text-xs">
                    {localize('com_own_agents_old_asks')}
                  </span>
                ) : null}
                <span id={whoseId} className="text-text-secondary block text-xs">
                  {localize(mine ? 'com_own_agents_whose_mine' : 'com_own_agents_whose_shared')}
                </span>
                {words ? (
                  <span id={askedId} className="text-text-secondary block text-xs break-words">
                    {localize('com_own_agents_said', { words })}
                    {needsWrite ? (
                      <span className="block">
                        {localize(
                          asked?.[server]?.toRead
                            ? 'com_own_agents_needs_write_to_read'
                            : 'com_own_agents_needs_write',
                        )}
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </span>
              <LevelMenu
                label={localize('com_own_agents_level_for', { service: label })}
                describedBy={words ? `${whoseId} ${askedId}` : whoseId}
                value={chosen.find((each) => each.server === server)?.level}
                levels={levels}
                missing={missing}
                onChange={(level) => onChange(withLevel(chosen, server, level))}
                testId={`agent-level-${server}`}
              />
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section
      aria-labelledby={headingId}
      aria-describedby={error ? errorId : undefined}
      className="flex flex-col gap-2"
    >
      <h3 id={headingId} tabIndex={-1} data-field="tools" className="text-base font-semibold">
        {localize('com_own_agents_tools')}
      </h3>
      {error ? (
        <p id={errorId} role="alert" className="text-text-destructive text-sm">
          {error}
        </p>
      ) : null}
      {body}
    </section>
  );
}
