import type { Agents } from 'librechat-data-provider';
import { GROUP_MEMORY_REASON, noteGroupMemory } from './groupMemory';

const call = (name: string): Agents.ToolApprovalRequest => ({
  name,
  tool_call_id: name,
  arguments: {},
  description: 'This is a write.',
});

const configs = async () => ({ 'team-memory': { groupMemory: true }, telegram: {} });

describe('noteGroupMemory', () => {
  it('says the group memory is shared on its own calls and on no other', async () => {
    const payload: Agents.HumanInterruptPayload = {
      type: 'tool_approval',
      action_requests: [call('retain_mcp_team-memory'), call('send_message_mcp_telegram')],
      review_configs: [],
    };
    const noted = await noteGroupMemory(payload, configs);
    expect(
      noted.type === 'tool_approval' && noted.action_requests.map((r) => r.description),
    ).toEqual([`This is a write. ${GROUP_MEMORY_REASON}`, 'This is a write.']);
  });
});
