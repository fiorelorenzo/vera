/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The tools of a sheet: one row for each service the person reaches, with whose account it is and what the agent may do with
 * it. Every row starts off. A level the head does not offer is not in the list, and the row says why in words. A service the
 * agent was given and the person no longer reaches is listed first, with what a save will do with it.
 */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { Button, Dropdown, Spinner } from '@librechat/client';
import type { AgentConnector, AgentLevel, ConnectorOption } from '~/data-provider';
import { LEVELS, LEVEL_NAMES, LEVEL_TEXTS, missingLevels } from './sheetWords';
import { useGetStartupConfig } from '~/data-provider';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';

const OFF = 'off';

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
  lostNames,
  onChange,
  error,
}: {
  /** The services the person reaches; undefined while they are read. */
  options: ConnectorOption[] | undefined;
  failed: boolean;
  onRetry: () => void;
  chosen: AgentConnector[];
  /** The names of services the agent has and lost, by server. */
  lostNames: Record<string, string>;
  onChange: (connectors: AgentConnector[]) => void;
  error?: string;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const errorId = useId();
  const rowId = useId();
  const { data: startupConfig } = useGetStartupConfig();

  const unreached = options
    ? chosen.filter(({ server }) => !options.some((option) => option.server === server))
    : [];

  let body: ReactNode;
  if (options == null && failed) {
    body = (
      <div role="alert" className="flex flex-wrap items-center gap-3">
        <p className="text-text-secondary text-sm">{localize('com_own_agents_tools_failed')}</p>
        <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  } else if (options == null) {
    body = (
      <p role="status" className="text-text-secondary flex min-h-11 items-center gap-2 text-sm">
        <Spinner className="size-4" />
        {localize('com_own_agents_tools_loading')}
      </p>
    );
  } else if (options.length === 0 && unreached.length === 0) {
    body = <p className="text-text-secondary text-sm">{localize('com_own_agents_tools_none')}</p>;
  } else {
    body = (
      <>
        <dl className="border-border-medium divide-border-medium divide-y border-y">
          {LEVELS.map((level) => (
            <div key={level} className="flex flex-col gap-0.5 py-2 sm:flex-row sm:gap-3">
              <dt className="text-xs font-semibold sm:w-32 sm:shrink-0">
                {localize(LEVEL_NAMES[level])}
              </dt>
              <dd className="text-text-secondary text-xs">{localize(LEVEL_TEXTS[level])}</dd>
            </div>
          ))}
        </dl>
        <ul className="divide-border-medium border-border-medium divide-y border-y">
          {unreached.map(({ server }) => (
            <li key={server} className="flex min-h-14 flex-wrap items-center gap-3 py-2">
              <Logo
                logo={{ kind: 'connector', name: server }}
                name={lostNames[server] ?? server}
                hue={server}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium break-words">
                  {lostNames[server] ?? server}
                </span>
                <span className="text-status-warning block text-xs">
                  {localize('com_own_agents_lost_removed')}
                </span>
              </span>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                aria-label={localize('com_own_agents_remove_tool', {
                  service: lostNames[server] ?? server,
                })}
                onClick={() => onChange(withLevel(chosen, server, null))}
              >
                {localize('com_own_agents_remove')}
              </Button>
            </li>
          ))}
          {options.map(({ server, label, mine, levels, missing }) => {
            const level = chosen.find((each) => each.server === server)?.level;
            const whoseId = `${rowId}-${server}-whose`;
            const whyId = `${rowId}-${server}-why`;
            /* A level it already has stays listed when the head no longer offers it: the words under it say why. */
            const offered = LEVELS.filter((each) => levels.includes(each) || each === level);
            const groups = missingLevels(missing, levels);
            return (
              <li
                key={server}
                data-server={server}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
              >
                <Logo logo={{ kind: 'connector', name: server }} name={label} hue={server} />
                <span className="min-h-11 min-w-0 flex-1 content-center">
                  <span className="block text-sm font-medium break-words">{label}</span>
                  <span id={whoseId} className="text-text-secondary block text-xs">
                    {mine
                      ? localize('com_own_agents_whose_mine')
                      : localize('com_own_agents_whose_shared', {
                          name: startupConfig?.appTitle ?? '',
                        })}
                  </span>
                </span>
                {offered.length === 0 ? (
                  <span className="text-text-secondary text-sm">
                    {localize('com_own_agents_unavailable')}
                  </span>
                ) : (
                  <Dropdown
                    value={level ?? OFF}
                    onChange={(next) =>
                      onChange(
                        withLevel(chosen, server, next === OFF ? null : (next as AgentLevel)),
                      )
                    }
                    options={[
                      { value: OFF, label: localize('com_own_agents_level_off') },
                      ...offered.map((each) => ({
                        value: each,
                        label: localize(LEVEL_NAMES[each]),
                      })),
                    ]}
                    ariaLabel={localize('com_own_agents_level_for', { service: label })}
                    aria-describedby={groups.length > 0 ? `${whoseId} ${whyId}` : whoseId}
                    triggerClassName="min-h-11 min-w-40"
                    testId={`agent-level-${server}`}
                  />
                )}
                {groups.length > 0 ? (
                  <ul id={whyId} className="text-text-secondary w-full pl-10 text-xs">
                    {groups.map(({ levels: of, why }) => (
                      <li key={why ?? 'plain'}>
                        {localize('com_own_agents_missing', {
                          levels: of.map((each) => localize(LEVEL_NAMES[each])).join(', '),
                        })}
                        {why ? ` ${localize(why)}` : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      </>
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
