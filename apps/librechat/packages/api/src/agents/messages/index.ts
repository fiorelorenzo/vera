/** TENANT-ONLY. Messages leave first (docs/develop/head/approvals.md, "Messages leave first"). */
import type { LCTool } from '@librechat/agents';
import type { MessageServer } from './describe';
import type { ServerLanguage } from '../../utils/personLanguage';
import type { TurnMessages } from './order';
import type { EditedCall } from '../hitl/edited';
import { createMessageDescriber } from './describe';

export * from './describe';
export * from './directory';
export * from './held';
export * from './order';
export * from './pause';
export * from './said';
export * from './send';
export * from './unsent';

/** An agent of the run, as far as the schemas of its tools go. */
interface SchemaAgent {
  /** A child not yet loaded has its id and no tools. */
  id?: string;
  toolDefinitions?: LCTool[];
  toolRegistry?: Map<string, LCTool>;
}

export function createTurnMessages({
  servers,
  agents,
  asks,
  approved,
  held,
  edited,
  keep,
  language,
}: {
  servers: Record<string, MessageServer | undefined> | undefined;
  agents: readonly SchemaAgent[];
  asks: TurnMessages['asks'];
  approved?: readonly string[];
  held?: readonly string[];
  edited?: ReadonlyMap<string, EditedCall>;
  keep?: TurnMessages['keep'];
  language?: ServerLanguage;
}): { turn: TurnMessages; addAgent: (agent: SchemaAgent) => void } {
  const schemas = new Map<string, unknown>();
  const addAgent = (agent: SchemaAgent) => {
    for (const tool of [
      ...(agent.toolDefinitions ?? []),
      ...(agent.toolRegistry?.values() ?? []),
    ]) {
      schemas.set(tool.name, tool.parameters);
    }
  };
  agents.forEach(addAgent);
  return {
    addAgent,
    turn: {
      describe: createMessageDescriber(servers, (name) => schemas.get(name), language),
      asks,
      approved: new Set(approved),
      held: new Set(held),
      returned: new Map(),
      named: new Map(),
      read: new Map(),
      holds: (name) => schemas.has(name),
      edited: edited ?? new Map(),
      keep,
    },
  };
}
