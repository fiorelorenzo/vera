import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Preview } from '../models/Preview';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const table = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const mockGet = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { get: (...a: unknown[]) => mockGet(...a) },
}));

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const wrap = (people = ['ada@example.com', 'luca@example.com']) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } }, logger: quiet })}
    >
      <Preview people={people} />
    </QueryClientProvider>,
  );

const plan = {
  id: 'claude-plan#claude-ada.json',
  providerId: 'claude-plan',
  accountId: 'claude-ada.json',
  label: 'Claude di Seaview',
  name: 'Claude di Seaview',
  detail: 'ada@example.com',
  kind: 'subscription',
  service: 'claude',
  models: [
    {
      id: 'opus',
      label: 'Opus',
      ref: 'claude-plan/opus#claude-ada.json',
      endpoint: 'claude-plan',
      alsoOn: ['Claude di Luca'],
    },
    {
      id: 'haiku',
      label: 'Haiku',
      ref: 'claude-plan/haiku#claude-ada.json',
      endpoint: 'claude-plan',
    },
  ],
};
const key = {
  id: 'box',
  providerId: 'box',
  label: 'Box',
  kind: 'openai-compatible',
  models: [{ id: 'llama', label: 'Llama', ref: 'box/llama', endpoint: 'box' }],
};
const answer = (over: Record<string, unknown> = {}) => ({
  person: 'luca@example.com',
  role: 'Staff',
  proxy: { state: 'up' },
  groups: [plan, key],
  ...over,
});

const pick = (email: string) =>
  fireEvent.change(screen.getByLabelText('Person'), { target: { value: email } });

beforeEach(() => mockGet.mockReset());

describe('what does a person see', () => {
  it('asks nothing until a person is chosen, and offers every person of the installation', () => {
    wrap();
    const options = within(screen.getByLabelText('Person')).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      'Choose a person',
      'ada@example.com',
      'luca@example.com',
    ]);
    expect(mockGet).not.toHaveBeenCalled();
    expect(screen.queryByTestId('picker-preview')).toBeNull();
  });

  it("asks for the chosen person's picker and draws its groups as the chat does, read only", async () => {
    mockGet.mockResolvedValue(answer());
    wrap();
    pick('luca@example.com');
    const panel = await screen.findByTestId('picker-preview');
    expect(mockGet).toHaveBeenCalledWith('/api/tenant/accounts/choices?person=luca%40example.com');
    expect(panel.textContent).toContain('Role: Staff');
    const groups = within(panel).getAllByRole('group');
    expect(groups.map((g) => g.textContent)).toEqual([
      expect.stringContaining('Claude di Seaview'),
      expect.stringContaining('Box'),
    ]);
    expect(groups[0].textContent).toContain('Opus');
    expect(groups[0].textContent).toContain('Haiku');
    expect(groups[1].textContent).toContain('Llama');
    // The account that would take over is named under the model, as their chip says it.
    expect(within(panel).getByTestId('model-also-on').textContent).toContain('Claude di Luca');
    expect(within(panel).queryAllByRole('button')).toEqual([]);
    expect(panel.textContent).toContain('Read-only');
    expect(panel.textContent).toContain('luca@example.com');
    expect(panel.textContent).toContain('read as on');
  });

  it('reads the built-in role in words and asks again for another person', async () => {
    mockGet.mockResolvedValueOnce(answer({ role: 'member' }));
    wrap();
    pick('luca@example.com');
    expect((await screen.findByTestId('picker-preview')).textContent).toContain(
      'Role: Everyone else',
    );
    mockGet.mockResolvedValueOnce(answer({ person: 'ada@example.com', role: 'Admins' }));
    pick('ada@example.com');
    await waitFor(() =>
      expect(mockGet).toHaveBeenLastCalledWith(
        '/api/tenant/accounts/choices?person=ada%40example.com',
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('picker-preview').textContent).toContain('Role: Admins'),
    );
    pick('');
    expect(screen.queryByTestId('picker-preview')).toBeNull();
  });

  it('says in words that a person with no model picks only their voice own model', async () => {
    mockGet.mockResolvedValue(answer({ groups: [] }));
    wrap();
    pick('luca@example.com');
    const panel = await screen.findByTestId('picker-preview');
    expect(panel.textContent).toContain(
      "This person can pick no model: their voice's own model only.",
    );
    expect(within(panel).queryByTestId('model-group-list')).toBeNull();
  });

  it('says plan accounts are not read when the proxy is not up, and still lists the keys', async () => {
    mockGet.mockResolvedValue(answer({ proxy: { state: 'down' }, groups: [key] }));
    wrap();
    pick('luca@example.com');
    const panel = await screen.findByTestId('picker-preview');
    expect(panel.textContent).toContain('plan accounts are not read');
    expect(panel.textContent).toContain('Llama');
  });

  it('says the read failed, in a callout, and tries again on request', async () => {
    mockGet.mockRejectedValueOnce({ response: { status: 403 } });
    wrap();
    pick('luca@example.com');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The model list of luca@example.com could not be read.');
    mockGet.mockResolvedValueOnce(answer());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('picker-preview')).toBeTruthy();
    expect(mockGet).toHaveBeenCalledTimes(2);
  });
});
