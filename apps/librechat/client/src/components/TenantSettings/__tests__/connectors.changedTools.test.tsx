import React from 'react';
import { request } from 'librechat-data-provider';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChangedTools } from '../connectors/ChangedTools';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: { post: jest.fn(async () => ({ ok: true })) },
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const draw = (changes: React.ComponentProps<typeof ChangedTools>['changes'], canDismiss = true) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChangedTools
        changes={changes}
        canDismiss={canDismiss}
        titleOf={(name) => `Connector ${name}`}
      />
    </QueryClientProvider>,
  );

describe('the tools a connector changed', () => {
  it('names the quiet rules and the new tools, and says somebody looked to the service', async () => {
    draw({ tracker: { quiet: ['delete_*'], tools: ['RemoveIssue'] } });
    expect(screen.getByText('Rules that match no tool: delete_*')).toBeTruthy();
    expect(screen.getByText('Tools nobody has sorted: RemoveIssue')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'I have looked' }));
    await waitFor(() =>
      expect(request.post).toHaveBeenCalledWith(
        expect.stringContaining('/api/tenant/settings/connectors/tracker/seen'),
        {},
      ),
    );
  });

  it('names the tools apps outside are kept from', () => {
    draw({ tracker: { quiet: [], tools: [], changed: ['list_events'] } });
    expect(screen.getByText(/Apps outside Vera do not get them.*list_events/)).toBeTruthy();
  });

  it('offers no button to a reader who may not take the cards away', () => {
    draw({ tracker: { quiet: [], tools: ['RemoveIssue'] } }, false);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('draws nothing while no connector changed', () => {
    const { container } = draw({});
    expect(container.textContent).toBe('');
  });
});
