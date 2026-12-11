import { useLocalize } from '~/hooks';
import { Segmented } from './Choices';
import { toolLabel } from './connectors/ops';
import { Logo } from '~/components/Logo';
import { connectorLogo, serverTitleOf } from './labels';
import { currentValue, eagerBudget } from './ops';
import type { Staged, ToolCatalog, ToolCost } from './ops';
import type { Path } from './types';
import { formatNumber } from '~/utils';

type Lists = Record<string, string[]>;

type Props = {
  index: number;
  config: Record<string, any>;
  staged: Staged;
  catalog: ToolCatalog;
  /** The configuration's connectors, for the titles the person knows them by. */
  servers: Array<Record<string, any>>;
  lang: string;
  canWrite: boolean;
  onChange: (path: Path, value: unknown) => void;
};

const without = (list: string[], item: string) => list.filter((x) => x !== item);
const withItem = (list: string[], item: string) => (list.includes(item) ? list : [...list, item]);

/** A tool's key (`create_issue_mcp_linear-seaview`) as words: "Create issue (Linear Seaview)". */
function toolKeyWords(key: string, servers: Array<Record<string, any>>, lang: string): string {
  const at = key.lastIndexOf('_mcp_');
  if (at < 1) return toolLabel(key);
  return `${toolLabel(key.slice(0, at))} (${serverTitleOf(servers, key.slice(at + 5), lang)})`;
}

/** A record of lists with one key set, or removed when its list is empty. */
function setList(lists: Lists, server: string, list: string[] | undefined): Lists {
  const next = { ...lists };
  if (list === undefined || list.length === 0) {
    delete next[server];
  } else {
    next[server] = list;
  }
  return next;
}

/** Is `tool` available to the voice on `server`: not denied, or (with a keep list) kept. */
function available(tool: string, server: string, deny: Lists, keep: Lists): boolean {
  if (keep[server]) return keep[server].includes(tool);
  return !(deny[server] ?? []).includes(tool);
}

function Gauge({ total, ceiling, lang }: { total: number; ceiling: number; lang: string }) {
  const localize = useLocalize();
  const over = total > ceiling;
  const pct = Math.min(100, Math.round((total / ceiling) * 100));
  return (
    <div className="mb-3">
      <div
        role="meter"
        aria-valuemin={0}
        aria-valuemax={ceiling}
        aria-valuenow={total}
        aria-label={localize('com_tenant_settings_tools_budget')}
        className="bg-surface-tertiary h-2.5 w-full overflow-hidden rounded-full"
      >
        <div
          className={`h-full ${over ? 'bg-status-error' : 'bg-status-success'}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <p
        className={`mt-1 text-xs ${over ? 'text-status-error' : 'text-text-secondary'}`}
        data-testid="budget"
      >
        {localize('com_tenant_settings_tools_used', {
          total: formatNumber(total, lang),
          ceiling: formatNumber(ceiling, lang),
        })}
      </p>
      <p className="text-text-secondary text-xs">{localize('com_tenant_settings_tools_ceiling')}</p>
    </div>
  );
}

/**
 * A voice's tools: per mounted server, which of its tools the voice may use (a deny list, or a keep list) and which arrive
 * with their schema loaded up front, against the voice's budget. The ceiling is the operator's: shown, never editable, and a
 * tool that would cross it cannot be switched to up front.
 */
export function ToolsEditor({
  index,
  config,
  staged,
  catalog,
  servers: serverList,
  lang,
  canWrite,
  onChange,
}: Props) {
  const localize = useLocalize();
  const get = (name: string) => currentValue(config, staged, ['voices', index, name]);
  const voice = {
    servers: (get('servers') ?? []) as string[],
    subagents: get('subagents'),
    eager: (get('eager') ?? []) as string[],
  };
  const deny = (get('deny') ?? {}) as Lists;
  const keep = (get('keep') ?? {}) as Lists;
  const ceiling = Number(get('ceiling')) || 0;
  const eager: string[] = voice.eager;
  const { total, unmeasured } = eagerBudget(voice, catalog, eager);

  const setEager = (next: string[]) => onChange(['voices', index, 'eager'], next);

  const toggleAvailable = (server: string, tool: ToolCost, on: boolean) => {
    if (keep[server]) {
      const list = on ? withItem(keep[server], tool.name) : without(keep[server], tool.name);
      onChange(['voices', index, 'keep'], { ...keep, [server]: list });
    } else {
      const list = on
        ? without(deny[server] ?? [], tool.name)
        : withItem(deny[server] ?? [], tool.name);
      onChange(['voices', index, 'deny'], setList(deny, server, list));
    }
    if (!on) setEager(without(eager, tool.key));
  };

  const switchMode = (server: string, tools: ToolCost[], mode: 'deny' | 'keep') => {
    const names = tools.filter((t) => available(t.name, server, deny, keep)).map((t) => t.name);
    if (mode === 'keep') {
      onChange(['voices', index, 'keep'], { ...keep, [server]: names });
      onChange(['voices', index, 'deny'], setList(deny, server, undefined));
    } else {
      const denied = tools.map((t) => t.name).filter((n) => !names.includes(n));
      onChange(['voices', index, 'deny'], setList(deny, server, denied));
      const nextKeep = { ...keep };
      delete nextKeep[server];
      onChange(['voices', index, 'keep'], nextKeep);
    }
  };

  const servers: string[] = voice.servers;
  const title = (server: string) => serverTitleOf(serverList, server, lang);
  const withTools = servers.filter((server) => (catalog.servers[server] ?? []).length > 0);
  const withoutTools = servers.filter((server) => !withTools.includes(server));
  return (
    <div className="py-3">
      {ceiling > 0 ? <Gauge total={total} ceiling={ceiling} lang={lang} /> : null}
      {unmeasured.length > 0 ? (
        <details className="text-text-secondary mb-2 text-xs">
          <summary className="text-text-primary cursor-pointer">
            {localize('com_tenant_settings_tools_unmeasured', { count: unmeasured.length })}
          </summary>
          <p className="mt-1 break-words">
            {unmeasured.map((key) => toolKeyWords(key, serverList, lang)).join(', ')}
          </p>
        </details>
      ) : null}
      {withTools.map((server) => {
        const tools = catalog.servers[server] ?? [];
        const mode = keep[server] ? 'keep' : 'deny';
        const mount = serverList.find((s) => s.name === server);
        return (
          <fieldset key={server} className="border-border-light mb-3 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">
              <span className="flex items-center gap-2">
                <Logo
                  logo={mount ? connectorLogo(mount) : null}
                  name={title(server)}
                  hue={server}
                  size="xs"
                />
                {title(server)}
              </span>
            </legend>
            <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="text-xs">{localize('com_tenant_settings_tools_mode')}</span>
              <Segmented
                label={`${title(server)}: ${localize('com_tenant_settings_tools_mode')}`}
                value={mode}
                disabled={!canWrite}
                onChange={(next) => switchMode(server, tools, next as 'deny' | 'keep')}
                options={[
                  { value: 'deny', label: localize('com_tenant_settings_tools_mode_deny') },
                  { value: 'keep', label: localize('com_tenant_settings_tools_mode_keep') },
                ]}
              />
            </div>
            <ul className="divide-border-light divide-y">
              {tools.map((tool) => {
                const on = available(tool.name, server, deny, keep);
                const up = eager.includes(tool.key);
                const blocked = !up && (!on || (ceiling > 0 && total + tool.cost > ceiling));
                return (
                  <li
                    key={tool.key}
                    className="flex flex-wrap items-center gap-x-4 gap-y-1 py-1.5 text-sm"
                  >
                    <label
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-2"
                      title={tool.name}
                    >
                      <input
                        type="checkbox"
                        className="h-5 w-5"
                        checked={on}
                        disabled={!canWrite}
                        onChange={(e) => toggleAvailable(server, tool, e.target.checked)}
                      />
                      <span className="break-words">{toolLabel(tool.name)}</span>
                    </label>
                    <label className="flex min-h-11 items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        className="h-5 w-5"
                        checked={up}
                        disabled={!canWrite || blocked}
                        onChange={(e) =>
                          setEager(
                            e.target.checked ? withItem(eager, tool.key) : without(eager, tool.key),
                          )
                        }
                      />
                      {localize('com_tenant_settings_tools_upfront')} (
                      {formatNumber(tool.cost, lang)})
                    </label>
                  </li>
                );
              })}
            </ul>
          </fieldset>
        );
      })}
      {withoutTools.length > 0 ? (
        <p className="text-text-secondary text-xs">
          {localize('com_tenant_settings_tools_none_for', {
            names: withoutTools.map(title).join(', '),
          })}
        </p>
      ) : null}
    </div>
  );
}
