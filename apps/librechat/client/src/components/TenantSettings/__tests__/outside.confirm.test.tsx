import React from 'react';
import { request } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import OutsideConfirm from '../OutsideConfirm';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: { get: jest.fn(async () => ({ keys: 3, people: 2 })) },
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

it('says how many keys of how many people stop before access from outside is turned on', async () => {
  const onConfirm = jest.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OutsideConfirm onCancel={jest.fn()} onConfirm={onConfirm} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/stop at once: 3\. People they belong to: 2/)).toBeTruthy();
  expect(request.get).toHaveBeenCalledWith(expect.stringContaining('/api/api-keys/closing'));
  fireEvent.click(screen.getByRole('button', { name: 'Turn it on' }));
  expect(onConfirm).toHaveBeenCalled();
});
