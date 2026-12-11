import fs from 'fs';
import path from 'path';
import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen, within } from '@testing-library/react';
import { CardErrorBoundary, ToolResultCard, ToolResultCards } from '../ToolResultCard';
import { formatDay } from '~/utils/format';
import store from '~/store';

/** The real English strings, so the assertions read what the screen says. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      ((globalThis as { __lang?: string }).__lang === 'it' ? it : en)[key]?.replace(
        /\{\{(\d+)\}\}/g,
        (_match: string, index: string) => String(values?.[Number(index)] ?? ''),
      ) ?? key,
  };
});

const read = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const linear = read('linear-list-issues.json');
const events = read('gws-get-events.txt');

function renderCard(name: string, output: string, lang = 'en-US') {
  (globalThis as { __lang?: string }).__lang = lang.startsWith('it') ? 'it' : 'en';
  return render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, lang)}>
      <ToolResultCard name={name} output={output} />
    </RecoilRoot>,
  );
}

const LINEAR = 'list_issues_mcp_linear-fiorelorenzo';

function expectSafeAnchors(container: HTMLElement, hosts: string[]) {
  const anchors = Array.from(container.querySelectorAll('a'));
  for (const anchor of anchors) {
    expect(anchor.getAttribute('target')).toBe('_blank');
    expect(anchor.getAttribute('rel')).toBe('noopener noreferrer');
    const url = new URL(anchor.getAttribute('href') ?? '');
    expect(url.protocol).toBe('https:');
    expect(hosts).toContain(url.hostname);
  }
  expect(container.querySelector('script, iframe, img, [onerror], [onclick]')).toBeNull();
  return anchors;
}

describe('Linear issues card', () => {
  it('draws one row per issue, each title linking to the issue', () => {
    const { container } = renderCard(LINEAR, linear);
    const card = screen.getByTestId('linear-card');
    expect(within(card).getAllByTestId('linear-row')).toHaveLength(6);
    const anchors = expectSafeAnchors(container, ['linear.app']);
    expect(anchors).toHaveLength(6);
    expect(anchors[0].getAttribute('href')).toBe(
      'https://linear.app/demo-workspace/issue/DEM-101/say-which-language-wins-in-the-demo-voice',
    );
    expect(anchors[0].firstChild?.textContent).toBe('Say which language wins in the demo voice');
    expect(anchors[0].textContent).toContain('opens in a new tab');
    const first = within(card).getAllByTestId('linear-row')[0];
    expect(within(first).getByText('DEM-101')).toBeTruthy();
    expect(within(first).getByText('In Review')).toBeTruthy();
    expect(within(first).getByText('High')).toBeTruthy();
    expect(within(first).getByText('Ada Rossi')).toBeTruthy();
    expect(within(first).getByText('area:tenant')).toBeTruthy();
    expect(within(first).getByText(formatDay('2026-10-06T16:52:13.589Z', 'en-US'))).toBeTruthy();
    // hasNextPage says so; the cap line is absent because every row is drawn.
    expect(screen.getByTestId('card-more-pages')).toBeTruthy();
    expect(screen.queryByTestId('card-more')).toBeNull();
  });

  it('colours the status chip from statusType, not from the status name', () => {
    renderCard(LINEAR, linear);
    const rows = screen.getAllByTestId('linear-row');
    const chipClass = (index: number, name: string) =>
      within(rows[index]).getByText(name).parentElement?.className ?? '';
    expect(chipClass(0, 'In Review')).toContain('status-warning');
    expect(chipClass(1, 'Backlog')).toContain('status-neutral');
    expect(chipClass(2, 'Done')).toContain('status-success');
    expect(chipClass(3, 'Canceled')).toContain('status-error');
    expect(chipClass(4, 'Triage')).toContain('status-info');
  });

  it('writes the dates and priorities in Italian when the app is in Italian', () => {
    renderCard(LINEAR, linear, 'it-IT');
    const first = screen.getAllByTestId('linear-row')[0];
    expect(within(first).getByText(formatDay('2026-10-06T16:52:13.589Z', 'it-IT'))).toBeTruthy();
    expect(within(first).getByText('Alta')).toBeTruthy();
    expect(screen.getByText('Issue di Linear')).toBeTruthy();
  });

  it('stops at 25 rows and says how many more are in the full result', () => {
    const data = JSON.parse(linear) as { issues: Array<Record<string, unknown>> };
    data.issues = Array.from({ length: 40 }, (_, i) => ({
      ...data.issues[0],
      id: `DEM-${300 + i}`,
    }));
    renderCard(LINEAR, JSON.stringify(data));
    expect(screen.getAllByTestId('linear-row')).toHaveLength(25);
    expect(screen.getByTestId('card-more').textContent).toBe('15 more in the full result');
  });

  it('draws hostile text inert and leaves a bad link unlinked', () => {
    const data = JSON.parse(linear) as { issues: Array<Record<string, unknown>> };
    data.issues[0].title =
      '<script>window.__pwned = 1</script><img src=x onerror="window.__pwned=1">';
    data.issues[0].url = 'javascript:window.__pwned=1';
    data.issues[1].title = 'Z'.repeat(10_000);
    data.issues[2].labels = ['<b>bold</b>'];
    const { container } = renderCard(LINEAR, JSON.stringify(data));
    expect(container.querySelector('script, img, b')).toBeNull();
    expect(container.textContent).toContain('<script>window.__pwned = 1</script>');
    expect(container.textContent).toContain('<b>bold</b>');
    expect(container.innerHTML).not.toMatch(/href="javascript:/i);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    // The row with the bad link is drawn as text, the other five still link.
    expectSafeAnchors(container, ['linear.app']);
    expect(container.querySelectorAll('a')).toHaveLength(5);
    expect((screen.getAllByTestId('linear-row')[1].textContent ?? '').length).toBeLessThan(400);
  });

  it('renders nothing for an output it does not recognise', () => {
    for (const output of [
      'Error: unauthorized',
      '{"issues":[]}',
      '{"issues":[{"id":"x"}]}',
      'plain text',
    ]) {
      const { container, unmount } = renderCard(LINEAR, output);
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });

  it('renders nothing for a tool it has no card for', () => {
    const { container } = renderCard('get_issue_mcp_linear-fiorelorenzo', linear);
    expect(container.innerHTML).toBe('');
  });
});

describe('Calendar agenda card', () => {
  it('groups events by day with all-day first and times in the events own offset', () => {
    const { container } = renderCard('get_events_mcp_gws-personal', events);
    const days = screen.getAllByTestId('agenda-day');
    expect(days).toHaveLength(2);
    expect(days[0].getAttribute('data-date')).toBe('2026-10-07');
    expect(days[0].textContent).toContain('Wednesday, October 7');
    const rows = within(days[0]).getAllByTestId('agenda-event');
    expect(rows.map((row) => within(row).getByRole('link').firstChild?.textContent)).toEqual([
      'Team offsite',
      'Train to Torino P.Susa',
      'Conference keynote | Day 1',
    ]);
    expect(rows[0].textContent).toContain('All day');
    expect(rows[0].textContent).toContain('until Thu, Oct 8');
    expect(rows[1].textContent).toContain('07:30 – 08:18');
    // Ends after midnight: the end day is named.
    expect(rows[2].textContent).toContain('17:00 – 01:00');
    expect(rows[2].textContent).toContain('until Thu, Oct 8');
    // A different offset shows its own time and names the offset.
    const ny = within(days[1]).getByTestId('agenda-event');
    expect(ny.textContent).toContain('09:00 – 09:30');
    expect(ny.textContent).toContain('UTC-04:00');
    // The base offset is not repeated on every row.
    expect(rows[1].textContent).not.toContain('UTC+02:00');
    const anchors = expectSafeAnchors(container, ['www.google.com']);
    expect(anchors).toHaveLength(4);
    expect(anchors[1].getAttribute('href')).toBe(
      'https://www.google.com/calendar/event?eid=ZGVtbzE',
    );
  });

  it('writes the day names in Italian', () => {
    renderCard('get_events_mcp_gws-seaview', events, 'it-IT');
    expect(screen.getAllByTestId('agenda-day')[0].textContent).toContain('mercoledì 7 ottobre');
    expect(screen.getAllByTestId('agenda-event')[0].textContent).toContain('Tutto il giorno');
  });

  it('renders nothing for the detailed layout or an unreadable date', () => {
    const { container } = renderCard(
      'get_events_mcp_gws-personal',
      `Successfully retrieved 1 events from calendar 'primary' for a@b.c:\n- "A" (Starts: nope, Ends: nope) ID: x | Link: l`,
    );
    expect(container.innerHTML).toBe('');
  });
});

describe('Stripe list card', () => {
  const STRIPE = 'stripe_api_read_mcp_stripe-production';

  it('draws subscriptions with the amount from minor units, a status chip and a dashboard link', () => {
    const { container } = renderCard(STRIPE, read('stripe-subscriptions.json'));
    const card = screen.getByTestId('stripe-card');
    expect(within(card).getAllByTestId('stripe-row')).toHaveLength(5);
    expect(screen.getByText('Stripe subscriptions')).toBeTruthy();
    const amounts = within(card)
      .getAllByTestId('stripe-amount')
      .map((cell) => cell.textContent);
    expect(amounts[0]).toBe('€49.00 / month');
    expect(amounts[3]).toBe('¥1,990,000 / year');
    const active = within(card).getAllByText('Active')[0];
    expect(active.parentElement?.className).toContain('status-success');
    expect(within(card).getByText('Past due').parentElement?.className).toContain('status-warning');
    const anchors = expectSafeAnchors(container, ['dashboard.stripe.com']);
    expect(anchors[0].getAttribute('href')).toBe(
      'https://dashboard.stripe.com/subscriptions/sub_1MowQVLkdIwHu7ix00000001',
    );
    expect(screen.getByTestId('card-more-pages')).toBeTruthy();
    // The card says what it is built on.
    expect(screen.getByTestId('stripe-unverified').textContent).toContain('not yet checked');
  });

  it('formats the amounts in the readers locale', () => {
    renderCard(STRIPE, read('stripe-invoices.json'), 'it-IT');
    const amounts = screen
      .getAllByTestId('stripe-amount')
      .map((cell) => (cell.textContent ?? '').replace(/\s/g, ' '));
    expect(amounts).toEqual(['49,00 €', '1.500,00 €', '9,90 €', '2.500,50 €']);
    expect(screen.getByText('Pagata')).toBeTruthy();
    expect(screen.getByText('Fatture Stripe')).toBeTruthy();
  });

  it('draws a customer search result without amount or status columns', () => {
    renderCard('stripe_api_search_mcp_stripe-production', read('stripe-customers.json'));
    expect(screen.getAllByTestId('stripe-row')).toHaveLength(2);
    expect(screen.queryAllByTestId('stripe-amount')).toHaveLength(0);
    expect(screen.getByText('Delinquent')).toBeTruthy();
  });

  it('draws charges and payment intents', () => {
    renderCard(STRIPE, read('stripe-charges.json'));
    expect(screen.getAllByText('Succeeded')).toHaveLength(2);
    expect(screen.getByText('Refunded')).toBeTruthy();
    expect(screen.getByText('Test mode')).toBeTruthy();
  });

  it('renders nothing for a Chargebee-shaped or unrecognised result', () => {
    const { container } = renderCard(
      'list_invoices_mcp_chargebee-production',
      '{"list":[{"invoice":{"id":"1"}}]}',
    );
    expect(container.innerHTML).toBe('');
    const second = renderCard(STRIPE, '{"list":[{"invoice":{"id":"1"}}]}');
    expect(second.container.innerHTML).toBe('');
  });
});

describe('accessibility and robustness', () => {
  it('gives each card a heading, one table with no duplicate name, sr-only headers when narrow', () => {
    renderCard(LINEAR, linear);
    expect(screen.getByRole('heading', { name: 'Linear issues' })).toBeTruthy();
    const table = screen.getByRole('table');
    expect(table.getAttribute('aria-label')).toBeNull();
    const header = within(table).getAllByRole('row')[0];
    expect(header.className).toContain('max-[759px]:sr-only');
    expect(header.className).not.toContain('max-[759px]:hidden');
    expect(within(header).getAllByRole('columnheader')).toHaveLength(6);
  });

  it('tells a screen reader that a link opens in a new tab', () => {
    const { container } = renderCard(LINEAR, linear);
    for (const anchor of Array.from(container.querySelectorAll('a'))) {
      expect(anchor.querySelector('.sr-only')?.textContent).toBe(' (opens in a new tab)');
    }
  });

  it('keeps two rows with the same identifier, each drawn once', () => {
    const data = JSON.parse(linear) as { issues: Array<Record<string, unknown>> };
    data.issues = [data.issues[0], data.issues[0]];
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    renderCard(LINEAR, JSON.stringify(data));
    expect(screen.getAllByTestId('linear-row')).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('states the agenda time zone once in the header, and says nothing extra for a plain row', () => {
    renderCard('get_events_mcp_gws-personal', events);
    expect(screen.getByTestId('card-meta').textContent).toBe('UTC+02:00');
    expect(screen.getAllByTestId('agenda-event')[1].textContent).not.toContain('UTC+02:00');
  });

  it('draws nothing, and does not throw, when the parse itself blows up', () => {
    const parse = jest.spyOn(JSON, 'parse').mockImplementation(() => {
      throw new Error('boom');
    });
    const { container } = renderCard(LINEAR, linear);
    parse.mockRestore();
    expect(container.innerHTML).toBe('');
  });

  it('turns a card that throws while drawing into nothing', () => {
    const Bomb = () => {
      throw new Error('render boom');
    };
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { container } = render(
      <CardErrorBoundary>
        <Bomb />
      </CardErrorBoundary>,
    );
    error.mockRestore();
    expect(container.innerHTML).toBe('');
  });

  it('writes a quarterly subscription as every three months, in both languages', () => {
    const output = JSON.stringify({
      object: 'list',
      data: [
        {
          id: 'sub_1MowQVLkdIwHu7ix',
          object: 'subscription',
          status: 'active',
          customer: 'cus_NffrFeUfNV2Hab1',
          items: {
            data: [
              {
                quantity: 1,
                price: {
                  unit_amount: 9000,
                  currency: 'eur',
                  recurring: { interval: 'month', interval_count: 3 },
                },
              },
            ],
          },
        },
      ],
    });
    const en = renderCard('stripe_api_read_mcp_stripe-production', output);
    expect(screen.getByTestId('stripe-amount').textContent).toContain('every 3 months');
    expect(screen.getByTestId('stripe-amount').textContent).not.toContain('/ month');
    en.unmount();
    renderCard('stripe_api_read_mcp_stripe-production', output, 'it-IT');
    expect(screen.getByTestId('stripe-amount').textContent).toContain('ogni 3 mesi');
  });
});

describe('ToolResultCards', () => {
  it('draws several finished calls in order and nothing for an empty list', () => {
    const { container } = render(
      <RecoilRoot>
        <ToolResultCards
          items={[
            { key: 'a', name: LINEAR, output: linear },
            { key: 'b', name: 'get_events_mcp_gws-personal', output: events },
          ]}
        />
      </RecoilRoot>,
    );
    expect(
      container.querySelectorAll('[data-testid="linear-card"], [data-testid="calendar-card"]'),
    ).toHaveLength(2);
    const empty = render(
      <RecoilRoot>
        <ToolResultCards items={[]} />
      </RecoilRoot>,
    );
    expect(empty.container.innerHTML).toBe('');
  });
});
