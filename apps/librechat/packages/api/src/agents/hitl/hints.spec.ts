import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { isHintedRead, recordToolHints } from './hints';

const URL = 'https://mcp.example.com/mcp';
const policy: TToolApprovalPolicy = {
  enabled: true,
  mode: 'default',
  hints: { servers: { shop: URL }, except: ['send_mcp_shop'] },
};
const tool = (name: string, readOnlyHint?: boolean, destructiveHint?: boolean) => ({
  name,
  annotations: { readOnlyHint, destructiveHint },
});

describe('a believed server’s own readOnlyHint', () => {
  it('lets run only what its server, at its address, declares read-only and not destructive', () => {
    recordToolHints('shop', URL, [
      tool('look', true),
      tool('shop_peek', true),
      tool('send', true),
      tool('wipe', true, true),
      tool('silent'),
    ]);
    recordToolHints('shop', 'https://elsewhere.example.com/mcp', [tool('silent', true)]);
    recordToolHints('other', URL, [tool('look', true)]);
    expect(isHintedRead(policy, 'look_mcp_shop')).toBe(true);
    expect(isHintedRead(policy, 'peek_mcp_shop')).toBe(true);
    expect(isHintedRead(policy, 'send_mcp_shop')).toBe(false);
    expect(isHintedRead(policy, 'wipe_mcp_shop')).toBe(false);
    expect(isHintedRead(policy, 'silent_mcp_shop')).toBe(false);
    expect(isHintedRead(policy, 'look_mcp_other')).toBe(false);
    expect(isHintedRead({ enabled: true }, 'look_mcp_shop')).toBe(false);
  });

  it('stops believing a tool that no longer says it', () => {
    recordToolHints('shop', URL, [tool('look', true)]);
    recordToolHints('shop', URL, [tool('look', false)]);
    expect(isHintedRead(policy, 'look_mcp_shop')).toBe(false);
  });
});
