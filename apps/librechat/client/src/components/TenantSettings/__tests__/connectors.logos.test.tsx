import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { Logo } from '~/components/Logo';
import { OWN_TOOL_ICONS, ownToolOf } from '~/components/Logo/ownTools';
import { connectorLogo } from '../labels';

const mockGet = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { getResponse: (...args: unknown[]) => mockGet(...args) },
}));

const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
).buffer;
const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const draw = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient({ logger: quiet })}>{ui}</QueryClientProvider>,
  );

const stdio = { kind: 'stdio', command: 'node', args: [] };
const http = (port: number) => ({ kind: 'streamable-http', url: `http://127.0.0.1:${port}/mcp` });

beforeEach(() => {
  mockGet.mockReset();
  mockGet.mockResolvedValue({
    status: 200,
    headers: { 'content-type': 'image/svg+xml' },
    data: SVG,
  });
});

describe('a connector of the installation is never a letter (LOR-935)', () => {
  it('draws a browser mount as the picture the head answers (Chrome), by its mount and not by a list of names', async () => {
    for (const name of ['browser', 'browser-studio']) {
      mockGet.mockClear();
      const { unmount } = draw(
        <Logo logo={connectorLogo({ name, transport: stdio })} name={name} />,
      );
      await waitFor(() => expect(screen.getByTestId('logo').dataset.logo).toBe('image'));
      expect(screen.getByTestId('logo').querySelector('img')).not.toBeNull();
      expect(mockGet).toHaveBeenCalledWith(
        `/api/tenant/settings/logos/connector/${name}`,
        expect.anything(),
      );
      unmount();
    }
  });

  it("draws one of Vera's own tools as an icon of the icon set, without asking the head for a picture", () => {
    for (const server of [
      { name: 'dispatch', transport: http(8319) },
      { name: 'pages', transport: http(8325) },
      { name: 'skills', transport: http(8323) },
      { name: 'artifacts', transport: http(8327) },
      { name: 'watch', transport: http(8324) },
      { name: 'websearch', transport: http(8320) },
    ]) {
      const { unmount } = draw(<Logo logo={connectorLogo(server)} name={server.name} />);
      const mark = screen.getByTestId('logo');
      expect(mark.dataset.logo).toBe('icon');
      expect(mark.dataset.tool).toBe(server.name);
      expect(mark.querySelector('svg')).not.toBeNull();
      expect(mark.dataset.letter).toBeUndefined();
      unmount();
    }
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('knows a memory server by its role, so a rename keeps its icon, and gives each tool an icon of its own', () => {
    const personal = { name: 'notes', memory: 'personal', transport: http(8300) };
    const group = { name: 'shared-archive', memory: 'group', transport: http(8333) };
    expect(connectorLogo(personal)).toEqual({ kind: 'own', tool: 'memory' });
    expect(connectorLogo(group)).toEqual({ kind: 'own', tool: 'memory' });
    expect(ownToolOf({ name: 'notes', transport: http(8300) })).toBeNull();
    const icons = Object.values(OWN_TOOL_ICONS);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it('draws a memory server as an icon, not a letter', () => {
    draw(
      <Logo
        logo={connectorLogo({ name: 'team-memory', memory: 'group', transport: http(8333) })}
        name="Team memory"
      />,
    );
    expect(screen.getByTestId('logo').dataset.logo).toBe('icon');
  });

  it('asks the head for any other connector, and leaves a connector a person added for themselves to its letter', () => {
    expect(connectorLogo({ name: 'wix', transport: stdio })).toEqual({
      kind: 'connector',
      name: 'wix',
    });
    expect(connectorLogo({ name: 'mine', personal: true })).toBeNull();
  });

  it("asks the head for a server that carries its own mark, even one of Vera's own tools", () => {
    expect(
      connectorLogo({ name: 'dispatch', logo: 'brand/logos/x.svg', transport: http(8319) }),
    ).toEqual({ kind: 'connector', name: 'dispatch' });
  });
});
