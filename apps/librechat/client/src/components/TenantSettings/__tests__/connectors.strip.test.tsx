import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { attentionOf } from '../connectors/attention';
import { ConnectorStrip } from '../connectors/ConnectorStrip';
import type { ConnectorFacts } from '../connectors/attention';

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

const at = '2026-11-02T08:00:00.000Z';
const connector = (over: Partial<ConnectorFacts> & { name: string }): ConnectorFacts => ({
  title: over.name,
  status: 'set',
  check: { at, ok: true, tools: 4 },
  ...over,
});
const build = (connectors: ConnectorFacts[], canFinish = true) =>
  attentionOf({ connectors, failure: (check) => check.reason ?? '?', canFinish });

describe('what needs the person in Connectors', () => {
  it('is empty when every connector works, was never checked, or is not checked', () => {
    expect(
      build([
        connector({ name: 'a' }),
        connector({ name: 'b', check: undefined }),
        connector({ name: 'c', status: 'none', check: undefined }),
      ]),
    ).toEqual([]);
    const { container } = render(<ConnectorStrip items={[]} onFinish={jest.fn()} />);
    expect(container.innerHTML).toBe('');
  });

  it('names a failed check, a sign-in nobody made, a sign-in that went, and a missing key, worst first', () => {
    const items = build([
      connector({ name: 'notion', title: 'Notion', status: 'unset', check: undefined }),
      connector({ name: 'linear', title: 'Linear', status: 'person', check: undefined }),
      connector({
        name: 'slack',
        title: 'Slack',
        status: 'person',
        check: { at, ok: false, reason: 'refused' },
      }),
      connector({
        name: 'stripe',
        title: 'Stripe',
        check: { at, ok: false, reason: 'the key was refused' },
      }),
    ]);
    expect(items.map((item) => item.id)).toEqual([
      'connector:stripe:failing',
      'connector:notion:key',
      'connector:linear:sign_in',
      'connector:slack:sign_in',
    ]);
    expect(items[0].level).toBe('error');
    expect(items.slice(1).every((item) => item.level === 'warn')).toBe(true);
    expect(items[0].values.reason).toBe('the key was refused');
    expect(items[2].key).toBe('com_tenant_settings_cw_strip_sign_in');
    expect(items[3].key).toBe('com_tenant_settings_cw_strip_sign_in_gone');
  });

  it('offers Finish for a sign-in only to a person who holds a wizard, and only shows the row otherwise', () => {
    const waiting = [connector({ name: 'linear', status: 'person', check: undefined })];
    expect(build(waiting)[0].action).toEqual({ kind: 'finish', server: 'linear' });
    expect(build(waiting, false)[0].action).toEqual({ kind: 'show' });
  });

  it('draws one line per item, finishes a sign-in', () => {
    const onFinish = jest.fn();
    render(
      <ConnectorStrip
        items={build([
          connector({ name: 'linear', title: 'Linear', status: 'person', check: undefined }),
        ])}
        onFinish={onFinish}
      />,
    );
    expect(screen.getByText('Linear: nobody has signed in yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    expect(onFinish).toHaveBeenCalledWith('linear');
  });
});
