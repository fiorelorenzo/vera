import { writeFileSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { canRunWithoutCard } from './runtime';
import { noteLateServers } from './lateServers';

/** What of a tool could run with no card, by its name, as a person's own agent's levels below `write` judge it. */
describe('canRunWithoutCard', () => {
  const policy: TToolApprovalPolicy = {
    enabled: true,
    mode: 'default',
    allow: ['get_x_mcp_crm'],
    ask: ['send_*_mcp_crm'],
    deny: ['drop_x_mcp_crm'],
    readCalls: [{ tool: 'call_mcp_crm', when: [{ argument: 'method', oneOf: ['GET'] }] }],
    chat: {
      reads: ['find_x_mcp_crm'],
      writeCalls: [{ tools: ['save_x_mcp_crm', 'send_x_mcp_crm'], optional: [], plain: [] }],
    },
  };

  it.each([
    ['get_x_mcp_crm', true],
    ['find_x_mcp_crm', true],
    ['save_x_mcp_crm', true],
    ['call_mcp_crm', true],
    ['send_x_mcp_crm', false],
    ['drop_x_mcp_crm', false],
    ['mystery_mcp_crm', false],
  ])('%s: %s', async (tool, free) => {
    expect(await canRunWithoutCard(policy, tool)).toBe(free);
  });

  it('runs everything where no policy asks', async () => {
    expect(await canRunWithoutCard(undefined, 'send_x_mcp_crm')).toBe(true);
    expect(await canRunWithoutCard({ enabled: false }, 'send_x_mcp_crm')).toBe(true);
  });

  it('asks of a tool nobody looked at since its connector changed, and of a connector added since', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unasked-'));
    const watch = join(dir, 'tool-watch.json');
    writeFileSync(watch, JSON.stringify({ version: 1, servers: { wiki: { known: ['old'] } } }));
    const open: TToolApprovalPolicy = { enabled: true, mode: 'bypass', watch };
    expect(await canRunWithoutCard(open, 'old_mcp_wiki')).toBe(true);
    expect(await canRunWithoutCard(open, 'new_mcp_wiki')).toBe(false);

    noteLateServers(['lately']);
    expect(await canRunWithoutCard(open, 'look_mcp_lately', {})).toBe(false);
    expect(await canRunWithoutCard(open, 'look_mcp_lately', { lately: {} })).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});
