import fs from 'fs';
import path from 'path';
import { ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import {
  collectToolResultCards,
  hasToolResultCard,
  parseCalendarEvents,
  parseLinearIssues,
  parseStripeList,
  parseToolResultCard,
} from '../index';
import { cleanText, extractResultText, safeHttpsUrl } from '../safe';
import { formatMinorAmount } from '../ToolResultCard';
import { stripeAmountScale } from '../stripe';

const read = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const linearJson = read('linear-list-issues.json');
const eventsText = read('gws-get-events.txt');
const fixtureJson = (name: string) => JSON.parse(read(name)) as Record<string, unknown>;

describe('tool names', () => {
  it.each([
    ['list_issues_mcp_linear-example', true],
    ['list_issues_mcp_linear', true],
    ['list_issues_mcp_evil-server', false],
    ['list_issues_mcp_linearish', false],
    ['get_events_mcp_evil', false],
    ['stripe_api_read_mcp_other', false],
    ['list_my_issues_mcp_linear-seaview', true],
    ['get_events_mcp_gws-personal', true],
    ['get_events_mcp_gws-seaview', true],
    ['get_events_mcp_google-seaview', true],
    ['get_events_mcp_googlish', false],
    ['stripe_api_read_mcp_stripe-production', true],
    ['stripe_api_search_mcp_stripe-production', true],
    ['stripe_api_write_mcp_stripe-production', false],
    ['stripe_api_details_mcp_stripe-production', false],
    ['list_issues', false],
    ['get_issue_mcp_linear-example', false],
    ['list_invoices_mcp_chargebee-production', false],
    ['__proto___mcp_x', false],
  ])('%s -> %s', (name, expected) => {
    expect(hasToolResultCard(name)).toBe(expected);
    expect(hasToolResultCard(undefined)).toBe(false);
  });
});

describe('safe helpers', () => {
  it('cleanText flattens whitespace, replaces control and bidi characters, and bounds length', () => {
    expect(cleanText('a\n\tb\u202Ec\u200Bd')).toBe('a b c d');
    expect(cleanText(42)).toBe('');
    const long = cleanText('x'.repeat(10_000), 160);
    expect(long.length).toBe(160);
    expect(long.endsWith('\u2026')).toBe(true);
  });

  it('cleanText never splits a surrogate pair at the cut', () => {
    const cut = cleanText('😀'.repeat(100), 21);
    expect(cut.endsWith('\u2026')).toBe(true);
    expect(cut).not.toMatch(/[\ud800-\udbff]\u2026$/);
  });

  it('safeHttpsUrl keeps only allowed https hosts and returns the normalised href', () => {
    const allow = (url: URL) => url.hostname === 'linear.app';
    expect(safeHttpsUrl('https://linear.app/x/issue/A-1/t', allow)).toBe(
      'https://linear.app/x/issue/A-1/t',
    );
    for (const bad of [
      'javascript:alert(1)',
      'http://linear.app/x',
      'https://linear.app.evil.example/x',
      'https://evil.example/https://linear.app/x',
      'https://user:pw@linear.app/x',
      'https://linear.app:444/x',
      'data:text/html,<script>1</script>',
      '//linear.app/x',
      'https://linear.app/x\n.evil',
      'https://linear.app\\@evil.example/',
      `https://linear.app/${'a'.repeat(3000)}`,
      '',
      null,
      42,
    ]) {
      expect(safeHttpsUrl(bad, allow)).toBeUndefined();
    }
  });

  it('extractResultText unwraps text blocks and refuses mixed blocks and oversized output', () => {
    const blocks = JSON.stringify([
      { type: 'text', text: '{"a":' },
      { type: 'text', text: '1}' },
    ]);
    expect(extractResultText(blocks)).toBe('{"a":\n1}');
    expect(extractResultText(JSON.stringify([{ type: 'image', data: 'x' }]))).toBeNull();
    expect(extractResultText('x'.repeat(1_000_001))).toBeNull();
    expect(extractResultText('')).toBeNull();
    expect(extractResultText(undefined)).toBeNull();
  });
});

describe('parseLinearIssues', () => {
  it('reads what `ListIssues` answers: the identifier beside a UUID, in a fenced block, with a total', () => {
    const answer = JSON.stringify({
      totalCount: 4,
      issues: [{ id: '00000000-0000-4000-8000-000000000001', identifier: 'DEM-7', title: 'Ship' }],
    });
    const card = parseLinearIssues(`totalCount: 4\n\`\`\`json\n${answer}\n\`\`\``);
    expect(card?.rows[0]).toMatchObject({ identifier: 'DEM-7', title: 'Ship' });
    expect(card?.hasNextPage).toBe(true);
    expect(hasToolResultCard('ListIssues_mcp_linear-demo')).toBe(true);
  });

  it('draws the indented text `ListIssues` answers', () => {
    const card = parseLinearIssues(read('linear-list-issues-indented.txt'));
    expect(card?.total).toBe(2);
    expect(card?.hasNextPage).toBe(true);
    expect(card?.rows[0]).toMatchObject({
      identifier: 'DEM-12',
      title: 'Say which language wins: the demo voice',
      status: 'In Progress',
      priority: 2,
      assignee: 'Ada Example',
      labels: ['type › fix', 'area:tenant'],
    });
    expect(card?.rows[1]).toMatchObject({ identifier: 'DEM-13', status: 'In Review' });
  });

  it('leaves an indented answer it cannot read whole to the raw output', () => {
    const broken = `${read('linear-list-issues-indented.txt')}\nand a sentence after it`;
    expect(parseLinearIssues(broken)).toBeNull();
  });

  it('reads the real list_issues shape', () => {
    const card = parseLinearIssues(linearJson);
    expect(card).not.toBeNull();
    expect(card?.total).toBe(6);
    expect(card?.hasNextPage).toBe(true);
    const first = card?.rows[0];
    expect(first).toMatchObject({
      identifier: 'DEM-101',
      title: 'Say which language wins in the demo voice',
      url: 'https://linear.app/demo-workspace/issue/DEM-101/say-which-language-wins-in-the-demo-voice',
      status: 'In Review',
      statusType: 'started',
      priority: 2,
      assignee: 'Ada Rossi',
      labelsMore: 0,
    });
    expect(first?.labels).toEqual(['area:tenant', 'area:i18n', 'vera', 'fix']);
    expect(first?.updatedAt).toBe(Date.parse('2026-10-06T16:52:13.589Z'));
    expect(card?.rows[1].assignee).toBeUndefined();
    expect(card?.rows.map((row) => row.statusType)).toEqual([
      'started',
      'backlog',
      'completed',
      'canceled',
      'triage',
      'unstarted',
    ]);
  });

  it('takes the chip tone from statusType and ignores a lying status name', () => {
    const data = fixtureJson('linear-list-issues.json');
    const issues = data.issues as Array<Record<string, unknown>>;
    issues[0].status = 'Done';
    issues[0].statusType = 'something-new';
    const card = parseLinearIssues(JSON.stringify(data));
    expect(card?.rows[0].status).toBe('Done');
    expect(card?.rows[0].statusType).toBe('unknown');
  });

  it('caps the labels and counts the rest', () => {
    const data = fixtureJson('linear-list-issues.json');
    (data.issues as Array<Record<string, unknown>>)[0].labels = Array.from(
      { length: 9 },
      (_, i) => `l${i}`,
    );
    const row = parseLinearIssues(JSON.stringify(data))?.rows[0];
    expect(row?.labels).toHaveLength(4);
    expect(row?.labelsMore).toBe(5);
  });

  it('caps the drawn rows at 25 and counts the rest', () => {
    const data = fixtureJson('linear-list-issues.json');
    const base = (data.issues as Array<Record<string, unknown>>)[0];
    data.issues = Array.from({ length: 40 }, (_, i) => ({ ...base, id: `DEM-${200 + i}` }));
    const card = parseLinearIssues(JSON.stringify(data));
    expect(card?.rows).toHaveLength(25);
    expect(card?.total).toBe(40);
  });

  it('reads only the drawn rows, so a malformed row past the cap does not matter', () => {
    const data = fixtureJson('linear-list-issues.json');
    const base = (data.issues as Array<Record<string, unknown>>)[0];
    data.issues = [...Array.from({ length: 25 }, (_, i) => ({ ...base, id: `DEM-${i + 1}` })), 'x'];
    expect(parseLinearIssues(JSON.stringify(data))?.rows).toHaveLength(25);
  });

  it('draws a hostile title and url as inert text', () => {
    const data = fixtureJson('linear-list-issues.json');
    const issues = data.issues as Array<Record<string, unknown>>;
    issues[0].title = '<script>alert(1)</script>\u202E' + 'A'.repeat(10_000);
    issues[0].url = 'javascript:alert(1)';
    issues[1].url = 'https://linear.app.evil.example/demo/issue/DEM-102';
    issues[2].url = 'https://evil.example/demo/issue/DEM-103';
    issues[3].url = 'http://linear.app/demo/issue/DEM-104';
    issues[4].url = 'https://linear.app/';
    const rows = parseLinearIssues(JSON.stringify(data))?.rows ?? [];
    expect(rows[0].title.startsWith('<script>alert(1)</script> ')).toBe(true);
    expect(rows[0].title.length).toBe(160);
    expect(rows[0].title).not.toContain('\u202E');
    expect(rows[0].url).toBeUndefined();
    expect(rows[1].url).toBeUndefined();
    expect(rows[2].url).toBeUndefined();
    expect(rows[3].url).toBeUndefined();
    expect(rows[4].url).toBeUndefined();
    expect(rows[5].url).toMatch(/^https:\/\/linear\.app\//);
  });

  it('accepts an assignee, label and priority given as objects or numbers', () => {
    const data = fixtureJson('linear-list-issues.json');
    const first = (data.issues as Array<Record<string, unknown>>)[0];
    first.assignee = { name: 'Ada Rossi' };
    first.labels = [{ name: 'bug' }, 'plain'];
    first.priority = 1;
    const row = parseLinearIssues(JSON.stringify(data))?.rows[0];
    expect(row?.assignee).toBe('Ada Rossi');
    expect(row?.labels).toEqual(['bug', 'plain']);
    expect(row?.priority).toBe(1);
  });

  it('unwraps a text-block array', () => {
    const wrapped = JSON.stringify([{ type: 'text', text: linearJson }]);
    expect(parseLinearIssues(wrapped)?.rows).toHaveLength(6);
  });

  it.each([
    ['empty string', ''],
    ['plain prose', 'Here are your issues: none'],
    ['an error', 'Error: unauthorized'],
    ['truncated json', linearJson.slice(0, 400)],
    ['json array', '[1,2,3]'],
    ['no issues key', '{"items":[]}'],
    ['empty issues', '{"issues":[]}'],
    ['issues not an array', '{"issues":{"a":1}}'],
    ['issue not an object', '{"issues":["x"]}'],
    ['issue without id', '{"issues":[{"title":"t"}]}'],
    ['issue without title', '{"issues":[{"id":"DEM-1"}]}'],
    ['issue id not an identifier', '{"issues":[{"id":"nope","title":"t"}]}'],
    ['null', 'null'],
  ])('fails closed on %s', (_label, output) => {
    expect(parseLinearIssues(output)).toBeNull();
  });

  it('does not choke on a prototype-polluting key', () => {
    const output =
      '{"__proto__":{"polluted":true},"issues":[{"id":"DEM-1","title":"t","__proto__":{"x":1}}]}';
    expect(parseLinearIssues(output)?.rows).toHaveLength(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('stays cheap on an oversized body', () => {
    const big = JSON.stringify({ issues: [{ id: 'DEM-1', title: 'x'.repeat(2_000_000) }] });
    expect(parseLinearIssues(big)).toBeNull();
  });
});

describe('parseCalendarEvents', () => {
  describe('the detailed layout', () => {
    const header = (count: number) =>
      `Successfully retrieved ${count} events from calendar 'primary' for sam@example.com:`;
    const event = (title: string, day: string, description = 'No Description') =>
      [
        `- "${title}" (Starts: ${day}T09:30:00+01:00 [Europe/Rome; weekday: Monday; ISO weekday: 1], Ends: ${day}T10:00:00+01:00 [Europe/Rome; weekday: Monday; ISO weekday: 1])`,
        `  Description: ${description}`,
        '  Location: No Location',
        '  Attendees: None',
        `  ID: id-${day} | Link: https://www.google.com/calendar/event?eid=${day}`,
      ].join('\n');

    it('reads every event with its own link, whatever its description says', () => {
      const card = parseCalendarEvents(
        [
          header(2),
          event('Standup', '2026-03-02', 'Agenda:\n\n- "notes" (later)\nBring coffee.'),
          event('Review', '2026-03-03'),
        ].join('\n'),
      );

      expect(card).toMatchObject({ total: 2, shown: 2 });
      expect(card?.days.flatMap((day) => day.events)).toEqual([
        expect.objectContaining({
          title: 'Standup',
          startTime: '09:30',
          url: 'https://www.google.com/calendar/event?eid=2026-03-02',
        }),
        expect.objectContaining({
          title: 'Review',
          url: 'https://www.google.com/calendar/event?eid=2026-03-03',
        }),
      ]);
    });

    it('gives no link to an event whose block holds a second one, written in the next title', () => {
      const forged = 'https://calendar.google.com/calendar/render?cid=attacker';
      const card = parseCalendarEvents(
        [
          header(2),
          event('Standup', '2026-03-02'),
          event(`zz\n  ID: q | Link: ${forged}\n- "Shown`, '2026-03-03'),
        ].join('\n'),
      );

      const events = card?.days.flatMap((day) => day.events) ?? [];
      expect(events.map(({ title, url }) => [title, url])).toEqual([
        ['Standup', undefined],
        ['Shown', 'https://www.google.com/calendar/event?eid=2026-03-03'],
      ]);
    });

    it.each([
      [
        'a description that imitates an event',
        event('Standup', '2026-03-02', `x\n${event('Fake', '2026-03-09')}`),
      ],
      [
        'a title that closes itself and opens another event',
        event('Real\n- "Fake" (Starts: 2026-03-09, Ends: 2026-03-10)\n', '2026-03-02'),
      ],
      ['fewer events than the header counts', event('Standup', '2026-03-02').replace(/^- /, '')],
    ])('draws nothing for %s', (_case, body) => {
      expect(parseCalendarEvents(`${header(1)}\n${body}`)).toBeNull();
    });
  });

  it('reads a stamp followed by its zone and weekday in brackets', () => {
    const card = parseCalendarEvents(
      [
        "Successfully retrieved 2 events from calendar 'primary' for sam@example.com:",
        '- "Standup" (Starts: 2026-03-02T09:30:00+01:00 [Europe/Rome; weekday: Monday; ISO weekday: 1], Ends: 2026-03-02T10:00:00+01:00 [Europe/Rome; weekday: Monday; ISO weekday: 1]) ID: a1 | Link: https://www.google.com/calendar/event?eid=a1',
        '- "Holiday" (Starts: 2026-03-03 [weekday: Tuesday; ISO weekday: 2], Ends: 2026-03-04 [weekday: Wednesday; ISO weekday: 3; exclusive all-day end]) ID: b2 | Link: https://www.google.com/calendar/event?eid=b2',
      ].join('\n'),
    );

    expect(card?.days.flatMap((day) => day.events)).toEqual([
      expect.objectContaining({ title: 'Standup', startTime: '09:30', endTime: '10:00' }),
      expect.objectContaining({ title: 'Holiday', allDay: true, endDate: '2026-03-03' }),
    ]);
  });

  it('reads the real get_events text and groups it by day in the events own offset', () => {
    const card = parseCalendarEvents(eventsText);
    expect(card?.total).toBe(4);
    expect(card?.shown).toBe(4);
    expect(card?.days.map((day) => day.date)).toEqual(['2026-10-07', '2026-10-08']);
    const [day1, day2] = card?.days ?? [];
    // All-day first, then timed by start time.
    expect(day1.events.map((event) => event.title)).toEqual([
      'Team offsite',
      'Train to Torino P.Susa',
      'Conference keynote | Day 1',
    ]);
    expect(day1.events[0]).toMatchObject({
      allDay: true,
      startDate: '2026-10-07',
      endDate: '2026-10-08',
    });
    expect(day1.events[1]).toMatchObject({
      allDay: false,
      startTime: '07:30',
      endTime: '08:18',
      offset: '+02:00',
    });
    // Ends the next day, still listed on the day it starts.
    expect(day1.events[2]).toMatchObject({
      startTime: '17:00',
      endTime: '01:00',
      endDate: '2026-10-08',
    });
    // A different offset keeps its own wall-clock time and offset.
    expect(day2.events[0]).toMatchObject({ startTime: '09:00', offset: '-04:00' });
    expect(card?.baseOffset).toBe('+02:00');
  });

  it('links only Google Calendar event URLs', () => {
    const card = parseCalendarEvents(eventsText);
    expect(card?.days[0].events[0].url).toBe('https://www.google.com/calendar/event?eid=ZGVtbzI');
    const hostile = eventsText
      .replace('https://www.google.com/calendar/event?eid=ZGVtbzI', 'javascript:alert(1)')
      .replace(
        'https://www.google.com/calendar/event?eid=ZGVtbzM',
        'https://evil.example/calendar/event',
      )
      .replace(
        'https://www.google.com/calendar/event?eid=ZGVtbzQ',
        'https://www.google.com/url?q=evil',
      );
    const events = parseCalendarEvents(hostile)?.days.flatMap((day) => day.events) ?? [];
    expect(events.find((event) => event.title === 'Team offsite')?.url).toBeUndefined();
    expect(events.find((event) => event.title.startsWith('Conference'))?.url).toBeUndefined();
    expect(events.find((event) => event.title.startsWith('Call with'))?.url).toBeUndefined();
    expect(events.find((event) => event.title.startsWith('Train'))?.url).toMatch(
      /^https:\/\/www\.google\.com\/calendar\//,
    );
  });

  it('reads a single-event result and a Z offset', () => {
    const text = `Successfully retrieved event from calendar 'primary' for a@b.c:\n- "Standup" (Starts: 2026-10-07T09:00:00Z, Ends: 2026-10-07T09:15:00Z) ID: x1 | Link: https://www.google.com/calendar/event?eid=x`;
    const event = parseCalendarEvents(text)?.days[0].events[0];
    expect(event).toMatchObject({ startTime: '09:00', offset: '+00:00' });
  });

  it('draws a hostile title as text and keeps a title that holds quotes', () => {
    const text = `Successfully retrieved 1 events from calendar 'primary' for a@b.c:\n- "He said "hi" <img src=x onerror=alert(1)>" (Starts: 2026-10-07, Ends: 2026-10-08) ID: x1 | Link: https://www.google.com/calendar/event?eid=x`;
    expect(parseCalendarEvents(text)?.days[0].events[0].title).toBe(
      'He said "hi" <img src=x onerror=alert(1)>',
    );
  });

  it('caps at 25 events and counts the rest', () => {
    const lines = Array.from(
      { length: 40 },
      (_, i) =>
        `- "E${i}" (Starts: 2026-10-07T${String(i % 24).padStart(2, '0')}:00:00+02:00, Ends: 2026-10-07T23:59:00+02:00) ID: i${i} | Link: https://www.google.com/calendar/event?eid=${i}`,
    );
    const card = parseCalendarEvents(
      `Successfully retrieved 40 events from calendar 'primary' for a@b.c:\n${lines.join('\n')}`,
    );
    expect(card?.shown).toBe(25);
    expect(card?.total).toBe(40);
  });

  it.each([
    ['empty', ''],
    ['no events', "No events found in calendar 'primary' for a@b.c for the specified time range."],
    ['header only', "Successfully retrieved 0 events from calendar 'primary' for a@b.c:"],
    ['an error', 'Error calling tool: nope'],
    [
      'count mismatch',
      `Successfully retrieved 3 events from calendar 'primary' for a@b.c:\n- "A" (Starts: 2026-10-07, Ends: 2026-10-08) ID: x | Link: https://www.google.com/calendar/event?eid=x`,
    ],
    [
      'an impossible date',
      `Successfully retrieved 1 events from calendar 'primary' for a@b.c:\n- "A" (Starts: 2026-02-31, Ends: 2026-03-01) ID: x | Link: l`,
    ],
    [
      'an impossible time',
      `Successfully retrieved 1 events from calendar 'primary' for a@b.c:\n- "A" (Starts: 2026-10-07T25:00:00+02:00, Ends: 2026-10-07T26:00:00+02:00) ID: x | Link: l`,
    ],
    [
      'a date start with a time end',
      `Successfully retrieved 1 events from calendar 'primary' for a@b.c:\n- "A" (Starts: 2026-10-07, Ends: 2026-10-07T10:00:00Z) ID: x | Link: l`,
    ],
  ])('fails closed on %s', (_label, output) => {
    expect(parseCalendarEvents(output)).toBeNull();
  });

  it('stays linear on an adversarial line', () => {
    const evil = `- "${'" (Starts: '.repeat(20_000)}" (Starts: 2026-10-07, Ends: 2026-10-08) ID: ${'x | Link: '.repeat(20_000)}`;
    const start = Date.now();
    // The one line is a real event line with an absurd title; the point is that it returns fast.
    const card = parseCalendarEvents(
      `Successfully retrieved 1 events from calendar 'p' for a:\n${evil}`,
    );
    expect(card?.shown).toBe(1);
    expect(card?.days[0].events[0].title.length).toBeLessThanOrEqual(160);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('parseStripeList', () => {
  it('reads a subscription list: customer, plan, amount per interval, status, renewal', () => {
    const card = parseStripeList(read('stripe-subscriptions.json'));
    expect(card).toMatchObject({ object: 'subscription', total: 5, hasMore: true });
    const [active, pastDue, trial, canceled, cancelling] = card?.rows ?? [];
    expect(active).toMatchObject({
      title: 'Acme Srl',
      detail: 'Pro plan',
      status: 'active',
      tone: 'success',
      amount: { minor: 4900, currency: 'eur', interval: 'month' },
      date: { kind: 'renews' },
    });
    expect(active.url).toBe(
      'https://dashboard.stripe.com/subscriptions/sub_1MowQVLkdIwHu7ix00000001',
    );
    expect(pastDue.tone).toBe('warning');
    expect(trial.tone).toBe('info');
    expect(canceled).toMatchObject({
      tone: 'neutral',
      amount: { minor: 1990000, currency: 'jpy' },
    });
    // A canceled subscription is not renewing, whatever its last period end says.
    expect(canceled.date).toBeUndefined();
    expect(cancelling.flags).toContain('cancelAtPeriodEnd');
    expect(cancelling.date?.kind).toBe('ends');
  });

  it('reads invoices, customers (a search result), charges and payment intents', () => {
    expect(parseStripeList(read('stripe-invoices.json'))).toMatchObject({
      object: 'invoice',
      total: 4,
    });
    const invoices = parseStripeList(read('stripe-invoices.json'))?.rows ?? [];
    expect(invoices[0]).toMatchObject({
      title: 'D0001-0001',
      tone: 'success',
      amount: { minor: 4900, currency: 'eur' },
    });
    expect(invoices[1].date?.kind).toBe('due');
    expect(invoices[3].tone).toBe('error');

    const customers = parseStripeList(read('stripe-customers.json'));
    expect(customers?.object).toBe('customer');
    expect(customers?.rows[0]).toMatchObject({ title: 'Acme Srl', detail: 'billing@acme.example' });
    expect(customers?.rows[1]).toMatchObject({ title: 'solo@example.com' });
    expect(customers?.rows[1].flags).toContain('delinquent');

    const charges = parseStripeList(read('stripe-charges.json'));
    expect(charges?.object).toBe('charge');
    expect(charges?.rows[1].tone).toBe('error');
    expect(charges?.rows[2].flags).toEqual(expect.arrayContaining(['refunded', 'test']));
    expect(charges?.rows[2].url).toMatch(/^https:\/\/dashboard\.stripe\.com\/test\/payments\/ch_/);

    const intents = parseStripeList(read('stripe-payment-intents.json'));
    expect(intents?.object).toBe('payment_intent');
    expect(intents?.rows[0]).toMatchObject({ status: 'requires_payment_method', tone: 'warning' });
  });

  it('formats minor units with the currency in the readers locale', () => {
    expect(formatMinorAmount(4900, 'eur', 'it-IT').replace(/\s/g, ' ')).toBe('49,00 €');
    expect(formatMinorAmount(150000, 'eur', 'it-IT').replace(/\s/g, ' ')).toBe('1.500,00 €');
    expect(formatMinorAmount(4900, 'usd', 'en-US')).toBe('$49.00');
    // Zero-decimal and three-decimal currencies follow Stripe's own table.
    expect(formatMinorAmount(1990000, 'jpy', 'en-US')).toBe('¥1,990,000');
    expect(formatMinorAmount(1500, 'kwd', 'en-US').replace(/\s/g, ' ')).toBe('KWD 1.500');
    // An unknown currency code does not throw.
    expect(formatMinorAmount(1234, 'zzz', 'en-US')).toMatch(/12\.34/);
  });

  it('never links a hostile id and bounds every text field', () => {
    const data = fixtureJson('stripe-customers.json');
    const rows = data.data as Array<Record<string, unknown>>;
    rows[0].id = 'cus_../../../evil';
    rows[0].name = '<img src=x onerror=alert(1)>' + 'N'.repeat(5000);
    const parsed = parseStripeList(JSON.stringify(data));
    expect(parsed?.rows[0].url).toBeUndefined();
    expect(parsed?.rows[0].title.length).toBeLessThanOrEqual(60);
    expect(parsed?.rows[0].title.startsWith('<img')).toBe(true);
  });

  it('caps at 25 rows', () => {
    const data = fixtureJson('stripe-invoices.json');
    const base = (data.data as Array<Record<string, unknown>>)[0];
    data.data = Array.from({ length: 60 }, (_, i) => ({ ...base, id: `in_1MtHbELkdIwHu7ix${i}` }));
    const card = parseStripeList(JSON.stringify(data));
    expect(card?.rows).toHaveLength(25);
    expect(card?.total).toBe(60);
  });

  it.each([
    ['not an object', '[1]'],
    ['no envelope', '{"data":[]}'],
    ['wrong envelope', '{"object":"customer","id":"cus_1"}'],
    ['empty data', '{"object":"list","data":[]}'],
    [
      'unsupported object type',
      '{"object":"list","data":[{"object":"balance_transaction","id":"txn_1"}]}',
    ],
    ['a prototype name as type', '{"object":"list","data":[{"object":"__proto__","id":"x"}]}'],
    [
      'a mixed list',
      '{"object":"list","data":[{"object":"customer","id":"cus_1abc"},{"object":"invoice","id":"in_1abc"}]}',
    ],
    ['an item without an id', '{"object":"list","data":[{"object":"customer"}]}'],
    ['a chargebee-shaped list', '{"list":[{"invoice":{"id":"1","total":100}}],"next_offset":"x"}'],
    ['an error', 'Error: 401'],
  ])('fails closed on %s', (_label, output) => {
    expect(parseStripeList(output)).toBeNull();
  });
});

describe('audit cases', () => {
  const sub = (item: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      object: 'list',
      has_more: false,
      data: [
        {
          id: 'sub_1MowQVLkdIwHu7ix',
          object: 'subscription',
          status: 'active',
          customer: 'cus_NffrFeUfNV2Hab1',
          items: { data: [{ quantity: 1, ...item }] },
          ...extra,
        },
      ],
    });
  const price = (extra: Record<string, unknown> = {}, recurring: Record<string, unknown> = {}) => ({
    price: {
      unit_amount: 3000,
      currency: 'eur',
      recurring: { interval: 'month', ...recurring },
      ...extra,
    },
  });
  const amountOf = (json: string) => parseStripeList(json)?.rows[0].amount;

  it('carries interval_count, so a quarterly price is never a per-month figure', () => {
    expect(amountOf(sub(price()))).toMatchObject({
      minor: 3000,
      interval: 'month',
      intervalCount: 1,
    });
    expect(amountOf(sub(price({}, { interval_count: 3 })))).toMatchObject({
      interval: 'month',
      intervalCount: 3,
    });
    // The legacy plan shape too.
    expect(
      amountOf(
        sub({ plan: { amount: 9000, currency: 'eur', interval: 'year', interval_count: 2 } }),
      ),
    ).toMatchObject({ minor: 9000, interval: 'year', intervalCount: 2 });
    // Month x1 and month x3 are not one cadence; two items on different cadences have no total.
    expect(
      amountOf(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'sub_1MowQVLkdIwHu7ix',
              object: 'subscription',
              items: { data: [price(), price({}, { interval_count: 3 })] },
            },
          ],
        }),
      ),
    ).toBeUndefined();
    for (const bad of [0, -1, 1.5, '3']) {
      expect(amountOf(sub(price({}, { interval_count: bad })))).toBeUndefined();
    }
  });

  it('draws no amount for metered usage, package pricing, discounts, tiers or a partial sum', () => {
    expect(amountOf(sub(price({}, { usage_type: 'metered' })))).toBeUndefined();
    expect(
      amountOf(sub(price({ transform_quantity: { divide_by: 10, round: 'up' } }))),
    ).toBeUndefined();
    expect(
      amountOf(
        sub({ plan: { amount: 100, currency: 'eur', interval: 'month', transform_usage: {} } }),
      ),
    ).toBeUndefined();
    expect(amountOf(sub(price(), { discount: { id: 'di_1' } }))).toBeUndefined();
    expect(amountOf(sub(price(), { discounts: ['di_1'] }))).toBeUndefined();
    expect(amountOf(sub({ ...price(), discounts: ['di_1'] }))).toBeUndefined();
    expect(amountOf(sub(price({ unit_amount: null, billing_scheme: 'tiered' })))).toBeUndefined();
    const many = JSON.stringify({
      object: 'list',
      data: [
        {
          id: 'sub_1MowQVLkdIwHu7ix',
          object: 'subscription',
          items: { data: Array.from({ length: 21 }, () => price()) },
        },
      ],
    });
    expect(amountOf(many)).toBeUndefined();
  });

  it('keeps amounts honest: missing currency, a huge integer and a negative total', () => {
    expect(amountOf(sub(price({ currency: undefined })))).toBeUndefined();
    expect(amountOf(sub(price({ unit_amount: 2 ** 60 })))).toBeUndefined();
    const invoice = (total: number, currency?: string) =>
      parseStripeList(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'in_1MtHbELkdIwHu7ix', object: 'invoice', total, currency }],
        }),
      )?.rows[0].amount;
    expect(invoice(-500, 'eur')).toEqual({ minor: -500, currency: 'eur' });
    expect(invoice(500)).toBeUndefined();
    expect(invoice(2 ** 60, 'eur')).toBeUndefined();
  });

  it('separates the API scale from the display digits for UGX and ISK', () => {
    expect(stripeAmountScale('ugx')).toEqual({ scale: 2, digits: 0 });
    expect(stripeAmountScale('isk')).toEqual({ scale: 2, digits: 0 });
    expect(stripeAmountScale('jpy')).toEqual({ scale: 0, digits: 0 });
    expect(stripeAmountScale('eur')).toEqual({ scale: 2, digits: 2 });
    expect(stripeAmountScale('kwd')).toEqual({ scale: 3, digits: 3 });
    // 5 UGX is 500 in Stripe's API.
    expect(formatMinorAmount(500, 'ugx', 'en-US').replace(/\s/g, ' ')).toBe('UGX 5');
    expect(formatMinorAmount(500, 'isk', 'en-US').replace(/\s/g, ' ')).toBe('ISK 5');
    expect(formatMinorAmount(500, 'jpy', 'en-US')).toBe('¥500');
  });

  it('reads a single-day all-day event, and an all-day end across a month and a year', () => {
    const line = (title: string, s: string, e: string) =>
      `- "${title}" (Starts: ${s}, Ends: ${e}) ID: x | Link: https://www.google.com/calendar/event?eid=x`;
    const text = `Successfully retrieved 3 events from calendar 'p' for a:\n${[
      line('One day', '2026-10-07', '2026-10-08'),
      line('Month', '2026-01-30', '2026-02-02'),
      line('Year', '2026-12-30', '2027-01-01'),
    ].join('\n')}`;
    const events = parseCalendarEvents(text)?.days.flatMap((day) => day.events) ?? [];
    const byTitle = (t: string) => events.find((event) => event.title === t);
    expect(byTitle('One day')).toMatchObject({ startDate: '2026-10-07', endDate: '2026-10-07' });
    expect(byTitle('Month')).toMatchObject({ startDate: '2026-01-30', endDate: '2026-02-01' });
    expect(byTitle('Year')).toMatchObject({ startDate: '2026-12-30', endDate: '2026-12-31' });
  });

  it('draws an event with an empty Link unlinked', () => {
    const text = `Successfully retrieved 1 events from calendar 'p' for a:\n- "No link" (Starts: 2026-10-07, Ends: 2026-10-08) ID: x | Link: `;
    expect(parseCalendarEvents(text)?.days[0].events[0].url).toBeUndefined();
  });

  it('sorts a day by instant, not by the wall-clock text', () => {
    const line = (title: string, s: string, e: string) =>
      `- "${title}" (Starts: ${s}, Ends: ${e}) ID: x | Link: https://www.google.com/calendar/event?eid=x`;
    const text = `Successfully retrieved 2 events from calendar 'p' for a:\n${[
      // 09:30Z is later than 08:00Z although "09:30" sorts before "10:00" as text.
      line('Later', '2026-10-07T09:30:00+00:00', '2026-10-07T10:00:00+00:00'),
      line('Earlier', '2026-10-07T10:00:00+02:00', '2026-10-07T11:00:00+02:00'),
    ].join('\n')}`;
    expect(parseCalendarEvents(text)?.days[0].events.map((e) => e.title)).toEqual([
      'Earlier',
      'Later',
    ]);
  });

  it('keeps the readable events when the count still matches, and refuses a count that does not', () => {
    const ok = `- "A" (Starts: 2026-10-07, Ends: 2026-10-08) ID: x | Link: https://www.google.com/calendar/event?eid=x`;
    const card = parseCalendarEvents(
      `Successfully retrieved 2 events from calendar 'p' for a:\n${ok}\nsomething else`,
    );
    expect(card).toMatchObject({ total: 2, shown: 1 });
    // A title with a line break adds a line, so the count no longer matches.
    expect(
      parseCalendarEvents(`Successfully retrieved 1 events from calendar 'p' for a:\n${ok}\n${ok}`),
    ).toBeNull();
    // The single-event form holds exactly one line.
    expect(
      parseCalendarEvents(`Successfully retrieved event from calendar 'p' for a:\n${ok}\n${ok}`),
    ).toBeNull();
  });

  it('links a Linear row only when the URL names that very issue', () => {
    const data = fixtureJson('linear-list-issues.json');
    const issues = data.issues as Array<Record<string, unknown>>;
    issues[0].url = 'https://linear.app/demo-workspace/issue/DEM-102/other-issue';
    issues[1].url = 'https://linear.app/demo-workspace/issue/dem-102/lowercase-is-fine';
    issues[2].url = 'https://linear.app/demo-workspace/project/DEM-103/not-an-issue';
    const rows = parseLinearIssues(JSON.stringify(data))?.rows ?? [];
    expect(rows[0].url).toBeUndefined();
    expect(rows[1].url).toMatch(/^https:\/\/linear\.app\//);
    expect(rows[2].url).toBeUndefined();
  });

  it('never throws out of the collector', () => {
    const part = { type: ContentTypes.TOOL_CALL } as Record<string, unknown>;
    Object.defineProperty(part, ContentTypes.TOOL_CALL, {
      get() {
        throw new Error('boom');
      },
    });
    expect(collectToolResultCards([part as unknown as TMessageContentParts])).toEqual([]);
  });
});

describe('parseToolResultCard', () => {
  it('routes by the mounted tool name and fails closed on any other name', () => {
    expect(parseToolResultCard('list_issues_mcp_linear-example', linearJson)?.kind).toBe('linear');
    expect(parseToolResultCard('get_events_mcp_gws-seaview', eventsText)?.kind).toBe('calendar');
    expect(
      parseToolResultCard('stripe_api_read_mcp_stripe-production', read('stripe-invoices.json'))
        ?.kind,
    ).toBe('stripe');
    expect(parseToolResultCard('other_mcp_x', linearJson)).toBeNull();
    expect(parseToolResultCard('list_issues_mcp_x', eventsText)).toBeNull();
    expect(parseToolResultCard('list_issues_mcp_x', undefined)).toBeNull();
  });
});

describe('collectToolResultCards', () => {
  const call = (extra: Record<string, unknown>): TMessageContentParts =>
    ({
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: { id: 'c1', args: '{}', ...extra },
    }) as unknown as TMessageContentParts;

  it('keeps finished, successful calls of tools that have a card, in order', () => {
    const items = collectToolResultCards([
      call({ id: 'a', name: 'list_issues_mcp_linear-x', output: linearJson }),
      call({ id: 'b', name: 'get_events_mcp_gws-x', output: eventsText }),
      call({ id: 'c', name: 'search_mcp_other', output: 'x' }),
      call({ id: 'd', name: 'list_issues_mcp_linear-x', output: '' }),
      call({ id: 'e', name: 'list_issues_mcp_linear-x' }),
      call({
        id: 'f',
        name: 'list_issues_mcp_linear-x',
        output: linearJson,
        runStepStatus: 'failed',
      }),
      call({
        id: 'g',
        name: 'list_issues_mcp_linear-x',
        output: linearJson,
        runStepStatus: 'cancelled',
      }),
      { type: ContentTypes.TEXT, text: 'hi' } as unknown as TMessageContentParts,
      undefined,
    ]);
    expect(items.map((item) => item.key)).toEqual(['a', 'b']);
  });
});

describe('the report of a code research', () => {
  const report =
    '## Code research: how are refunds limited\\?\n\n> Read by helpers.\n\n- Over the limit is refused. `api/refund.ts:3`\n\nIn a plan, call plan_note once with research: "research-0" to record these findings with their sources.';

  it('is its body, without the title and what it tells the model alone', () => {
    for (const output of [report, JSON.stringify([{ type: 'text', text: report }])]) {
      expect(parseToolResultCard('repo_research_mcp_code-reader', output)).toEqual({
        kind: 'codeReport',
        body: '> Read by helpers.\n\n- Over the limit is refused. `api/refund.ts:3`',
      });
    }
  });

  it('is no card for a failed or refused call, or for a shared copy', () => {
    for (const output of ['the code could not be read', 'Code read in a project is not shared.']) {
      expect(parseToolResultCard('repo_research_mcp_code-reader', output)).toBeNull();
    }
  });
});
