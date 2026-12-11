import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Logo, LogoPalette } from '../Logo';
import { hueFor, logoUrl } from '../logo';
import type { LogoPaletteMap, LogoRef } from '../logo';

const mockGet = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { getResponse: (...args: unknown[]) => mockGet(...args) },
}));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).buffer;
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
).buffer;
const answer = (type: string, data: ArrayBuffer, status = 200) => ({
  status,
  headers: { 'content-type': type },
  data,
});

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const draw = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient({ logger: quiet })}>{ui}</QueryClientProvider>,
  );

const PALETTE: LogoPaletteMap = {
  graphite: {
    fg: 'ink-1',
    bg: 'ground-1',
    ring: 'edge-1',
    dark: { fg: 'ink-2', bg: 'ground-2', ring: 'edge-2' },
  },
  accent: { fg: 'ink-3', bg: 'ground-3', ring: 'edge-3' },
};

beforeEach(() => mockGet.mockReset());

describe('a logo', () => {
  it('is an empty tile until its picture arrives, then the picture through an <img>', async () => {
    mockGet.mockResolvedValue(answer('image/png', PNG));
    draw(<Logo logo={{ kind: 'connector', name: 'linear-studio' }} name="Linear Studio" />);
    // While it loads the tile is empty: a letter would flash and read as a missing logo.
    expect(screen.getByTestId('logo').dataset.logo).toBe('pending');
    expect(screen.getByTestId('logo').dataset.letter).toBeUndefined();
    await waitFor(() => expect(screen.getByTestId('logo').dataset.logo).toBe('image'));
    const img = screen.getByTestId('logo').querySelector('img');
    expect(img?.getAttribute('alt')).toBe('');
    expect(img?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(screen.getByTestId('logo').getAttribute('aria-hidden')).toBe('true');
  });

  it('shows an SVG only through an <img>, never as markup of the page', async () => {
    mockGet.mockResolvedValue(answer('image/svg+xml', SVG));
    const { container } = draw(<Logo logo={{ kind: 'connector', name: 'x' }} name="X" />);
    await waitFor(() => expect(screen.getByTestId('logo').dataset.logo).toBe('image'));
    expect(container.querySelector('img')?.getAttribute('src')).toMatch(
      /^data:image\/svg\+xml;base64,/,
    );
    expect(container.querySelector('svg, script, circle')).toBeNull();
  });

  it.each([
    [
      'a missing logo',
      () => Promise.reject(Object.assign(new Error('404'), { response: { status: 404 } })),
    ],
    [
      'an answer that is not an image',
      () => Promise.resolve(answer('text/html', new TextEncoder().encode('<html>').buffer)),
    ],
    [
      'JSON',
      () => Promise.resolve(answer('application/json', new TextEncoder().encode('{}').buffer)),
    ],
    ['an empty picture', () => Promise.resolve(answer('image/png', new ArrayBuffer(0)))],
    ['a status that is not a success', () => Promise.resolve(answer('image/png', PNG, 204))],
  ])('stays the letter mark for %s, never a broken image', async (_what, reply) => {
    mockGet.mockImplementation(reply);
    const { container } = draw(
      <Logo logo={{ kind: 'profile-site', profile: 'main', host: 'example.com' }} name="Example" />,
    );
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('logo').dataset.logo).toBe('letter');
    expect(container.querySelector('img')).toBeNull();
  });

  it('goes back to the letter mark when the picture cannot be decoded', async () => {
    mockGet.mockResolvedValue(answer('image/png', PNG));
    const { container } = draw(<Logo logo={{ kind: 'connector', name: 'x' }} name="Xylo" />);
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(screen.getByTestId('logo').dataset.logo).toBe('letter');
    expect(container.querySelector('img')).toBeNull();
  });

  it('with nothing to look up asks nobody and is the letter mark', () => {
    draw(<Logo name="Dispatch" />);
    expect(mockGet).not.toHaveBeenCalled();
    expect(screen.getByTestId('logo').dataset.letter).toBe('DI');
  });

  it('asks only the head, at its own address, for every kind: no host of a site or a server is ever named', async () => {
    mockGet.mockResolvedValue(answer('image/png', PNG));
    const refs: LogoRef[] = [
      { kind: 'connector', name: 'linear-studio' },
      { kind: 'profile-site', profile: 'main', host: 'github.com' },
      { kind: 'tab-site', profile: 'browser', host: 'app.example.org' },
    ];
    draw(
      <>
        {refs.map((logo, i) => (
          <Logo key={i} logo={logo} name="x" />
        ))}
      </>,
    );
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(3));
    const urls = mockGet.mock.calls.map((call) => String(call[0]));
    expect(urls.sort()).toEqual([
      '/api/tenant/browser/logo/browser/app.example.org',
      '/api/tenant/settings/logos/connector/linear-studio',
      '/api/tenant/settings/logos/site/main/github.com',
    ]);
    for (const url of urls) {
      expect(url).toMatch(/^\/api\/tenant\//);
      expect(url).not.toMatch(/^[a-z]+:\/\//);
    }
  });

  it('is fetched once for every place that draws the same one', async () => {
    mockGet.mockResolvedValue(answer('image/png', PNG));
    const same: LogoRef = { kind: 'connector', name: 'linear-studio' };
    draw(
      <>
        <Logo logo={same} name="Linear" />
        <Logo logo={same} name="Linear" size="sm" />
        <Logo logo={same} name="Linear" size="xs" />
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId('logo')[2].dataset.logo).toBe('image'));
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

describe('the letter mark', () => {
  it.each([
    ['Seaview gestionale', 'SG'],
    ['Mistral', 'MI'],
    ['linear-studio', 'LS'],
    ['  x ', 'X'],
    ['', '?'],
  ])('is never one letter where the name has two: %s', (name, mark) => {
    draw(<Logo name={name} />);
    expect(screen.getByTestId('logo').dataset.letter).toBe(mark);
  });

  it('is the neutral tile where no palette is at hand', () => {
    draw(<Logo name="notion" />);
    const mark = screen.getByTestId('logo');
    expect(mark.dataset.hue).toBeUndefined();
    expect(mark.className).toContain('bg-surface-tertiary');
  });

  it("takes one hue of the tenant's palette by name, the same one every time, with the dark triple for the dark theme", () => {
    const { rerender } = draw(<Logo name="Linear" hue="linear-studio" palette={PALETTE} />);
    const first = screen.getByTestId('logo');
    const hue = first.dataset.hue as string;
    expect(Object.keys(PALETTE)).toContain(hue);
    const entry = PALETTE[hue];
    expect(first.style.getPropertyValue('--logo-bg')).toBe(entry.bg);
    expect(first.style.getPropertyValue('--logo-ring')).toBe(entry.ring);
    expect(first.style.getPropertyValue('--logo-fg-dark')).toBe((entry.dark ?? entry).fg);
    expect(first.className).toContain('dark:bg-[color:var(--logo-bg-dark)]');
    rerender(
      <QueryClientProvider client={new QueryClient({ logger: quiet })}>
        <Logo name="Linear" hue="linear-studio" palette={PALETTE} />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('logo').dataset.hue).toBe(hue);
  });

  it('reads the palette of the area it is drawn in', () => {
    draw(
      <LogoPalette.Provider value={PALETTE}>
        <Logo name="Slack" />
      </LogoPalette.Provider>,
    );
    expect(Object.keys(PALETTE)).toContain(screen.getByTestId('logo').dataset.hue);
  });

  it('is not tinted once the picture is there: a logo keeps its own colours on a neutral tile', async () => {
    mockGet.mockResolvedValue(answer('image/png', PNG));
    draw(<Logo logo={{ kind: 'connector', name: 'x' }} name="X" palette={PALETTE} />);
    await waitFor(() => expect(screen.getByTestId('logo').dataset.logo).toBe('image'));
    expect(screen.getByTestId('logo').dataset.hue).toBeUndefined();
    expect(screen.getByTestId('logo').style.getPropertyValue('--logo-bg')).toBe('');
  });
});

describe("a catalog connector's logo and a picture the page holds", () => {
  it("is fetched from the product's own catalog address, by id", async () => {
    mockGet.mockResolvedValue(answer('image/svg+xml', SVG));
    draw(<Logo logo={{ kind: 'catalog', id: 'linear' }} name="Linear" />);
    await waitFor(() => expect(screen.getByTestId('logo').dataset.logo).toBe('image'));
    expect(mockGet.mock.calls[0][0]).toBe('/api/tenant/settings/connectors/catalog/linear/logo');
    expect(logoUrl({ kind: 'catalog', id: 'a b' })).toBe(
      '/api/tenant/settings/connectors/catalog/a%20b/logo',
    );
  });

  it('is drawn at once from a data URL the page holds, with no request at all', () => {
    const src = 'data:image/png;base64,iVBORw0KGgo=';
    draw(<Logo logo={{ kind: 'image', src }} name="Tracker" />);
    expect(screen.getByTestId('logo').dataset.logo).toBe('image');
    expect(screen.getByTestId('logo').querySelector('img')?.getAttribute('src')).toBe(src);
    expect(mockGet).not.toHaveBeenCalled();
    expect(logoUrl({ kind: 'image', src })).toBeNull();
  });

  it('stays the letter mark for a picture that is not an image data URL', () => {
    draw(<Logo logo={{ kind: 'image', src: 'https://elsewhere.example/x.png' }} name="Tracker" />);
    expect(screen.getByTestId('logo').dataset.logo).toBe('letter');
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('hueFor and logoUrl', () => {
  it("chooses by name among the palette's own hues, stably, and spreads names over them", () => {
    const palette: LogoPaletteMap = Object.fromEntries(
      ['a', 'b', 'c', 'd'].map((hue) => [hue, { fg: hue, bg: hue, ring: hue }]),
    );
    const names = [
      'linear',
      'notion',
      'slack',
      'github.com',
      'google.com',
      'aws.amazon.com',
      'x.com',
      'jira',
    ];
    const chosen = names.map((name) => hueFor(name, palette));
    for (const hue of chosen) expect(['a', 'b', 'c', 'd']).toContain(hue);
    expect(chosen).toEqual(names.map((name) => hueFor(name, palette)));
    expect(new Set(chosen).size).toBeGreaterThan(1);
    expect(hueFor(' LINEAR ', palette)).toBe(hueFor('linear', palette));
    expect(hueFor('linear', {})).toBeNull();
    expect(hueFor('linear', undefined)).toBeNull();
  });

  it('answers at the head, with every part of the reference encoded', () => {
    expect(logoUrl({ kind: 'connector', name: 'a b/c' })).toBe(
      '/api/tenant/settings/logos/connector/a%20b%2Fc',
    );
    expect(logoUrl({ kind: 'tab-site', profile: 'p', host: 'h.example' })).toBe(
      '/api/tenant/browser/logo/p/h.example',
    );
  });
});
