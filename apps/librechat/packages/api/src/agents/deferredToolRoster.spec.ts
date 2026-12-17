import type { LCTool, LCToolRegistry } from '@librechat/agents';
import { describeDeferredTools } from './deferredToolRoster';

const deferred = (name: string, extra: Partial<LCTool> = {}): [string, LCTool] => [
  name,
  { name, defer_loading: true, ...extra },
];

describe('describeDeferredTools', () => {
  it('names each deferred tool under its server, tools and servers in a fixed order', () => {
    const registry: LCToolRegistry = new Map([
      deferred('view_image_mcp_workspace'),
      deferred('create_drive_file_mcp_google-personal-drive'),
      deferred('run_mcp_workspace'),
      deferred('list_drive_items_mcp_google-personal-drive'),
    ]);
    const text = describeDeferredTools(registry);
    expect(text).toContain('- google-personal-drive: create_drive_file, list_drive_items');
    expect(text).toContain('- workspace: run, view_image');
    expect(text.indexOf('google-personal-drive:')).toBeLessThan(text.indexOf('workspace:'));
    /** The same registry in another order is the same text, so the prompt cache holds. */
    expect(describeDeferredTools(new Map([...registry].reverse()))).toBe(text);
  });

  it('lists a tool that belongs to no server on its own line', () => {
    const registry: LCToolRegistry = new Map([
      deferred('web_search'),
      deferred('run_mcp_workspace'),
    ]);
    expect(describeDeferredTools(registry)).toContain('- built in: web_search');
  });

  it('skips tools that are bound from the start and tool_search itself', () => {
    const registry: LCToolRegistry = new Map([
      ['click_mcp_browser', { name: 'click_mcp_browser' }],
      ['tool_search', { name: 'tool_search', defer_loading: true }],
      deferred('run_mcp_workspace'),
    ]);
    const text = describeDeferredTools(registry);
    expect(text).toContain('- workspace: run');
    expect(text).not.toContain('click');
    expect(text).not.toMatch(/^- .*tool_search/m);
  });

  it('says nothing for an agent that holds no deferred tool', () => {
    expect(describeDeferredTools(undefined)).toBe('');
    expect(
      describeDeferredTools(new Map([['click_mcp_browser', { name: 'click_mcp_browser' }]])),
    ).toBe('');
  });
});
