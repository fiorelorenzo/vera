import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AreaProps } from '../areas/types';
import { PicturesRow } from '../voices/PicturesRow';
import { EMPTY_STAGED } from '../ops';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});
jest.mock('../CredentialRow', () => ({
  CredentialRow: ({ row }: { row: { ref: string } }) => <li data-testid={`key-${row.ref}`} />,
}));

const routes = [
  {
    kind: 'subscription',
    providerId: 'plan',
    label: 'ChatGPT plan',
    model: 'gpt-image-2',
    price: { listed: true, usd: { low: 0.006, medium: 0.053, high: 0.211 } },
    pricedOn: '2026-12-22',
  },
  {
    kind: 'openai',
    providerId: 'key',
    label: 'OpenAI',
    model: 'gpt-image-2',
    credential: 'OPENAI_API_KEY',
    price: { listed: false, usd: { low: 0.006, medium: 0.053, high: 0.211 } },
    pricedOn: '2026-12-22',
  },
];

const setup = ({ canWrite = true, pictures = false, held = routes } = {}) => {
  const onChange = jest.fn();
  const state = {
    config: { voices: [{ id: 'chat', ...(pictures && { pictures }) }] },
    pictureRoutes: held,
    credentials: [{ ref: 'OPENAI_API_KEY', set: false }],
  };
  render(
    <PicturesRow
      index={0}
      p={{ state, staged: EMPTY_STAGED, lang: 'en', canWrite, onChange } as unknown as AreaProps}
    />,
  );
  return onChange;
};

describe('the pictures row of a voice', () => {
  it('is off until turned on, and says who receives the description', () => {
    const onChange = setup();
    const toggle = screen.getByRole('switch', { name: 'Can make pictures' });
    expect(toggle).not.toBeChecked();
    expect(screen.getByText(/ChatGPT plan, OpenAI/)).toBeTruthy();
    expect(screen.queryByTestId('key-OPENAI_API_KEY')).toBeNull();
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'pictures'], true);
  });

  it('says what a picture is counted at, which price is assumed, and on which day', () => {
    setup();
    const prices = screen.getByTestId('voice-picture-prices');
    expect(prices).toHaveTextContent('ChatGPT plan: covered by the plan ($0.053 on a key).');
    expect(prices).toHaveTextContent('OpenAI: $0.053, assumed: gpt-image-2 has no listed price.');
    expect(prices).toHaveTextContent('December 22, 2026');
  });

  it('asks for the key of a route that has none once on', () => {
    setup({ pictures: true });
    expect(screen.getByTestId('key-OPENAI_API_KEY')).toBeTruthy();
  });

  it('cannot be turned on where no provider makes pictures', () => {
    setup({ held: [] });
    expect(screen.getByRole('switch', { name: 'Can make pictures' })).toBeDisabled();
  });

  it('shows nothing to a person who may not change settings', () => {
    setup({ canWrite: false, pictures: true });
    expect(screen.queryByTestId('voice-pictures')).toBeNull();
  });
});
