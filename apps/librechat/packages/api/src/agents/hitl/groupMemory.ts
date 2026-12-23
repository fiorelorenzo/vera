import { logger } from '@librechat/data-schemas';
import { normalizeServerName } from 'librechat-data-provider';
import type { Agents } from 'librechat-data-provider';
import { serverOfTool } from './card';

/** What the card and its writer are told of a call on the group memory, after the gate's own reason. */
export const GROUP_MEMORY_REASON =
  'What is saved in the group memory is shared with everyone on this installation, not only with you.';

/**
 * TENANT-ONLY. The gate has one reason for every call, so what holds only for the group memory is added here, to the calls on
 * its server (`groupMemory`) and to no other: a writer told of it in any form says it of whatever call it is wording. Where the
 * servers cannot be read the pause goes on without the sentence: the question matters more than the line under it.
 */
export async function noteGroupMemory(
  payload: Agents.HumanInterruptPayload,
  getServerConfigs: () => Promise<Record<string, { groupMemory?: boolean }>>,
): Promise<Agents.HumanInterruptPayload> {
  if (
    payload.type !== 'tool_approval' ||
    !payload.action_requests.some((request) => serverOfTool(request.name) != null)
  ) {
    return payload;
  }
  const configs = await getServerConfigs().catch((error) => {
    logger.warn(
      `[approval] the group memory's server could not be read: ${error?.message ?? error}`,
    );
    return {};
  });
  const group = new Set(
    Object.entries(configs)
      .filter(([, config]) => config.groupMemory === true)
      .map(([name]) => normalizeServerName(name)),
  );
  if (group.size === 0) {
    return payload;
  }
  return {
    ...payload,
    action_requests: payload.action_requests.map((request) =>
      group.has(serverOfTool(request.name) ?? '')
        ? {
            ...request,
            description: [request.description, GROUP_MEMORY_REASON].filter(Boolean).join(' '),
          }
        : request,
    ),
  };
}
