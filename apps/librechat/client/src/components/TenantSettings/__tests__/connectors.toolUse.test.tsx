import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { ToolUse } from '../connectors/ToolUse';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key} ${Object.values(values).join('/')}` : key,
}));

it('says how many tools a connector is used with and why the others are skipped, and nothing of a reason with no tool', () => {
  render(
    <ToolUse
      use={{
        tracker: { used: 4, writes: 3, unheld: 0, undeclared: 2, unaccepted: 0 },
        quiet: { listed: false },
      }}
      titleOf={(name) => name.toUpperCase()}
    />,
  );
  const tracker = within(screen.getByTestId('tool-use-tracker'));
  expect(tracker.getByText('com_tenant_settings_tool_use_used 4/9')).toBeInTheDocument();
  expect(tracker.getByText('com_tenant_settings_tool_use_writes 3')).toBeInTheDocument();
  expect(tracker.getByText('com_tenant_settings_tool_use_undeclared 2')).toBeInTheDocument();
  expect(tracker.queryByText(/unheld|unaccepted/)).not.toBeInTheDocument();
  expect(screen.getByTestId('tool-use-quiet')).toHaveTextContent(
    'com_tenant_settings_tool_use_unlisted',
  );
});
