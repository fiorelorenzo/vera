import { useLocalize } from '~/hooks';
import { Segmented } from '../../Choices';
import { Callout } from '../../ui';
import { gateOf, hasGlobCharacter } from '../ops';
import type { Gate } from '../ops';
import type { DiscoverTool } from './api';

export type Moved = { free: string[]; ask: string[] };

/** How many tools run freely and how many ask first, for the counter and the Add step's sentence. */
export function countGates(
  tools: readonly DiscoverTool[],
  proposal: Readonly<Record<string, Gate>>,
  moved: Moved,
): { free: number; asks: number } {
  const free = tools.filter((tool) => gateOf(tool.name, proposal, moved) === 'free').length;
  return { free, asks: tools.length - free };
}

/**
 * The ledger of a custom connector's tools (decided 2026-10-30): two groups, "Look like reads" and "Change things or unknown", each tool
 * with Runs freely / Asks first, pre-set from what the service proposed. The person reads it and confirms it with Next; a tool the
 * server adds later asks first until it is allowed. A tool whose name holds a pattern character cannot be written as itself in the
 * list of tools that run freely, so it stays on Asks first and says why.
 */
export function ToolLedger({
  tools,
  proposal,
  moved,
  onMove,
}: {
  tools: readonly DiscoverTool[];
  proposal: Readonly<Record<string, Gate>>;
  moved: Moved;
  onMove: (name: string, gate: Gate) => void;
}) {
  const localize = useLocalize();
  const reads = tools.filter((tool) => proposal[tool.name] === 'free');
  const others = tools.filter((tool) => proposal[tool.name] !== 'free');
  const { free, asks } = countGates(tools, proposal, moved);

  const group = (title: string, list: readonly DiscoverTool[], id: string) =>
    list.length === 0 ? null : (
      <section aria-labelledby={id} data-testid={id}>
        <h4 id={id} className="text-sm font-semibold">
          {title}{' '}
          <span className="text-text-secondary font-normal tabular-nums">({list.length})</span>
        </h4>
        <ul className="divide-border-light border-border-light mt-1 divide-y rounded-lg border px-3">
          {list.map((tool) => {
            const locked = hasGlobCharacter(tool.name);
            const gate = gateOf(tool.name, proposal, moved);
            return (
              <li
                key={tool.name}
                className="flex min-h-11 flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium break-all">{tool.name}</p>
                  {tool.description ? (
                    <p className="text-text-secondary text-xs break-words">{tool.description}</p>
                  ) : null}
                  {locked ? (
                    <p className="text-text-secondary text-xs">
                      {localize('com_tenant_settings_cw_tools_locked')}
                    </p>
                  ) : null}
                </div>
                <Segmented
                  label={localize('com_tenant_settings_cw_tools_row', { name: tool.name })}
                  value={gate}
                  disabled={locked}
                  className="w-full sm:w-auto"
                  onChange={(value) => onMove(tool.name, value === 'free' ? 'free' : 'asks')}
                  options={[
                    { value: 'free', label: localize('com_tenant_settings_cw_tools_free') },
                    { value: 'asks', label: localize('com_tenant_settings_cw_tools_asks') },
                  ]}
                />
              </li>
            );
          })}
        </ul>
      </section>
    );

  return (
    <>
      <p className="text-sm">{localize('com_tenant_settings_cw_tools_sentence')}</p>
      <p aria-live="polite" data-testid="cw-counter" className="text-sm font-medium tabular-nums">
        {localize('com_tenant_settings_cw_tools_counter', { free, asks })}
      </p>
      {tools.length === 0 ? (
        <Callout icon tone="info">
          {localize('com_tenant_settings_cw_tools_none')}
        </Callout>
      ) : null}
      {group(localize('com_tenant_settings_cw_tools_reads'), reads, 'cw-tools-reads')}
      {group(localize('com_tenant_settings_cw_tools_others'), others, 'cw-tools-others')}
      <p className="text-text-secondary text-sm">
        {localize('com_tenant_settings_cw_tools_later')}
      </p>
    </>
  );
}
