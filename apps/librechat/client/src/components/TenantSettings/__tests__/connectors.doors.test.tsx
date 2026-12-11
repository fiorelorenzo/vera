import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import Connectors from '../areas/Connectors';
import { EMPTY_STAGED } from '../ops';
import { rememberWizard } from '../connectors/wizard/common';
import type { AreaProps } from '../areas/types';
import type { SettingsState } from '../types';

// The people's names, avatars and memory counts are decoration the areas read from the head: none is asked here.
jest.mock('../usePeople', () => ({
  usePeopleProfiles: () => ({}),
  useMemoryCounts: () => undefined,
}));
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
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));
jest.mock('../useLinkedAccounts', () => ({
  useLinkedAccounts: () => ({ data: undefined, isError: false, error: null }),
}));
// The wizards have their own tests; here only which one opens, and with what, is under test.
jest.mock('../connectors/ConnectWizard', () => ({
  ConnectWizard: ({ onByAddress }: { onByAddress?: () => void }) => (
    <div data-testid="supported-wizard">
      {onByAddress ? (
        <button type="button" onClick={onByAddress}>
          {'by address'}
        </button>
      ) : null}
    </div>
  ),
}));
jest.mock('../connectors/CustomWizard', () => ({
  CustomWizard: () => <div data-testid="custom-wizard" />,
}));

let location = '';
const Where = () => {
  const here = useLocation();
  location = `${here.pathname}${here.search}`;
  return null;
};

const linear = {
  name: 'linear',
  title: 'Linear',
  transport: { kind: 'streamable-http', url: 'https://mcp.linear.example/mcp' },
  auth: { kind: 'oauth' },
};
const notion = {
  name: 'notion',
  title: 'Notion',
  transport: { kind: 'streamable-http', url: 'https://mcp.notion.example/mcp' },
  auth: { kind: 'header', header: 'Authorization', ref: 'CONN_NOTION_KEY', scheme: 'Bearer' },
};
const docs = {
  name: 'docs',
  title: 'Docs',
  transport: { kind: 'streamable-http', url: 'https://mcp.docs.example/mcp' },
  auth: { kind: 'none' },
};

const props = (
  capabilities: string[],
  over: {
    servers?: unknown[];
    checks?: SettingsState['connectorChecks'];
    staged?: AreaProps['staged'];
  } = {},
): AreaProps => ({
  schema: {},
  state: {
    revision: 'r1',
    config: {
      voices: [{ id: 'chat', label: { en: 'Chat' }, servers: ['linear'] }],
      servers: over.servers ?? [],
      roles: [],
      credentials: { CONN_NOTION_KEY: 'conn_notion_key.secret' },
    },
    credentials: [
      {
        ref: 'CONN_NOTION_KEY',
        set: true,
        updatedAt: null,
        source: 'vault',
        editable: true,
        reason: null,
        usedBy: ['server notion'],
      },
    ],
    jobs: [],
    capabilities,
    connectorChecks: over.checks,
  },
  staged: over.staged ?? EMPTY_STAGED,
  lang: 'en',
  canWrite: capabilities.includes('settings.write'),
  catalog: { servers: {}, own: {} },
  onChange: jest.fn(),
  onFile: jest.fn(),
  onJob: jest.fn(),
});

const setup = (area: AreaProps, search = 'area=connectors') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/?${search}`]}>
        <Where />
        <Connectors {...area} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

const addButton = () =>
  screen.getByRole('button', { name: 'Add a connector' }) as HTMLButtonElement;

/** Add, then the answer to whose the connector is. */
const add = (whose: 'installation' | 'mine' = 'installation') => {
  fireEvent.click(addButton());
  fireEvent.click(screen.getByTestId(`connector-owner-${whose}`));
};

beforeEach(() => {
  location = '';
  rememberWizard(null);
});

describe('whose the new connector is', () => {
  it('is asked first, in place of the list, before any wizard opens', () => {
    setup(props(['settings.read', 'connectors.add_supported'], { servers: [linear] }));
    fireEvent.click(addButton());
    expect(screen.getByText('Whose connector is it?')).toBeTruthy();
    expect(location).toContain('add=whose');
    expect(screen.queryByTestId('supported-wizard')).toBeNull();
    expect(screen.queryByText("The installation's connectors")).toBeNull();
  });

  it("leads one's own to the person's Connections page, at the first step of the door they hold", () => {
    const list = setup(props(['settings.read', 'connectors.add_supported']));
    add('mine');
    expect(location).toBe('/settings?area=my-connections&add=supported&step=choose');
    list.unmount();
    setup(props(['settings.read', 'connectors.add_custom']));
    add('mine');
    expect(location).toBe('/settings?area=my-connections&add=custom&step=address');
  });

  it('goes back to the list on Cancel', () => {
    setup(props(['settings.read', 'connectors.add_supported'], { servers: [linear] }));
    fireEvent.click(addButton());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(location).not.toContain('add=');
    expect(screen.getByText("The installation's connectors")).toBeTruthy();
  });

  it('is not asked of a person who cannot add, even from a hand-made address', () => {
    setup(props(['settings.read']), 'area=connectors&add=whose');
    expect(screen.queryByText('Whose connector is it?')).toBeNull();
    expect(addButton().disabled).toBe(true);
  });
});

describe('the doors of Add a connector', () => {
  it('opens the list of supported connectors for a person who holds only that, with no card for an address', async () => {
    setup(props(['settings.read', 'connectors.add_supported']));
    expect(addButton().disabled).toBe(false);
    add();
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
    expect(location).toContain('add=supported');
    expect(location).toContain('step=choose');
    expect(screen.queryByText('by address')).toBeNull();
  });

  it('opens the address step directly for a person who holds only that', async () => {
    setup(props(['settings.read', 'connectors.add_custom']));
    add();
    expect(await screen.findByTestId('custom-wizard')).toBeTruthy();
    expect(location).toContain('add=custom');
    expect(location).toContain('step=address');
  });

  it('opens the list for a person who holds both, with the address one card away', async () => {
    setup(props(['settings.read', 'connectors.add_supported', 'connectors.add_custom']));
    add();
    fireEvent.click(await screen.findByText('by address'));
    expect(await screen.findByTestId('custom-wizard')).toBeTruthy();
    expect(location).toContain('add=custom');
    expect(location).not.toContain('catalog=');
  });

  it('treats settings.write as holding both', async () => {
    setup(props(['settings.read', 'settings.write']));
    expect(addButton().disabled).toBe(false);
    add();
    expect(await screen.findByText('by address')).toBeTruthy();
  });

  it('disables Add with its sentence for a person who holds neither, and a hand-made address cannot open a wizard', () => {
    setup(props(['settings.read']), 'area=connectors&add=supported&step=choose');
    expect(addButton().disabled).toBe(true);
    expect(screen.getByText('You cannot add connectors. Ask an administrator.')).toBeTruthy();
    expect(screen.queryByTestId('supported-wizard')).toBeNull();
  });

  it('is not blocked by edits waiting to be saved elsewhere, and says nothing about saving first', () => {
    setup(
      props(['settings.read', 'connectors.add_supported'], {
        staged: { ...EMPTY_STAGED, edits: { x: { path: ['brand', 'name'], value: 'A' } } },
      }),
    );
    expect(addButton().disabled).toBe(false);
    expect(screen.queryByText(/Save or discard/)).toBeNull();
  });

  it('puts Add in the header once there is a connector, and in the empty state before', () => {
    const first = setup(props(['settings.read', 'connectors.add_supported']));
    expect(screen.getAllByRole('button', { name: 'Add a connector' }).length).toBe(1);
    first.unmount();
    setup(props(['settings.read', 'connectors.add_supported'], { servers: [linear] }));
    expect(screen.getAllByRole('button', { name: 'Add a connector' }).length).toBe(1);
  });
});

describe('a wizard left open is resumed', () => {
  it('comes back to the same step when the area is entered again, and not after Cancel', async () => {
    rememberWizard('add=supported&step=connect&catalog=linear&server=linear');
    setup(props(['settings.read', 'connectors.add_supported']));
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
    expect(location).toContain('step=connect');
    expect(location).toContain('catalog=linear');
  });

  it('does not resume for a person who no longer holds that door', () => {
    rememberWizard('add=custom&step=access&server=x');
    setup(props(['settings.read', 'connectors.add_supported']));
    expect(screen.queryByTestId('custom-wizard')).toBeNull();
  });
});

describe('the rows say whether the connector works', () => {
  const at = '2026-10-30T09:15:00.000Z';
  const rows = (checks: SettingsState['connectorChecks']) =>
    setup(
      props(['settings.read', 'connectors.add_supported'], {
        servers: [linear, notion, docs],
        checks,
      }),
    );
  const state = (name: string) => screen.getByTestId(`connector-state-${name}`);

  it('reads Working, Sign-in missing, Failing with its reason and Not checked from the last check the service kept', () => {
    rows({
      docs: { at, ok: false, code: 'unreachable' },
      notion: { at, ok: true, tools: 9, asks: 3 },
    });
    expect(within(state('notion')).getByText('Working')).toBeTruthy();
    expect(within(state('notion')).getByText(/Checked/)).toBeTruthy();
    expect(within(state('docs')).getByText('Failing')).toBeTruthy();
    expect(within(state('docs')).getByText('Nothing answered at that address')).toBeTruthy();
    expect(within(state('linear')).getByText('Sign-in missing')).toBeTruthy();
  });

  it('says Not checked when nothing was checked, and Key missing when the key is gone', () => {
    rows(undefined);
    expect(within(state('docs')).getByText('Not checked')).toBeTruthy();
    expect(within(state('notion')).getByText('Not checked')).toBeTruthy();
    const client = new QueryClient();
    const gone = props(['settings.read', 'connectors.add_supported'], { servers: [notion] });
    gone.state.credentials = [{ ...gone.state.credentials[0], set: false }];
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Connectors {...gone} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getAllByText('Key missing').length).toBeGreaterThan(0);
  });

  it('offers Finish for an OAuth connector nobody signed in to, reopening the wizard at its Check step, and not once it works', async () => {
    rows(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Finish adding Linear' }));
    expect(await screen.findByTestId('supported-wizard')).toBeTruthy();
    expect(location).toContain('add=supported');
    expect(location).toContain('step=check');
    expect(location).toContain('server=linear');
  });

  it("opens the custom wizard's Check step for a person who holds only the address door", async () => {
    setup(props(['settings.read', 'connectors.add_custom'], { servers: [linear] }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish adding Linear' }));
    expect(await screen.findByTestId('custom-wizard')).toBeTruthy();
    expect(location).toContain('add=custom');
    expect(location).toContain('step=check');
  });

  it('offers no Finish once a check passed, or to a person with neither door', () => {
    setup(
      props(['settings.read', 'connectors.add_supported'], {
        servers: [linear],
        checks: { linear: { at, ok: true } },
      }),
    );
    expect(screen.queryByRole('button', { name: /Finish adding/ })).toBeNull();
    expect(within(state('linear')).getByText('Working')).toBeTruthy();
  });
});

describe('a wizard that is open shows nothing of the list', () => {
  it('replaces the list in the same page', async () => {
    setup(
      props(['settings.read', 'connectors.add_supported'], { servers: [linear] }),
      'area=connectors&add=supported&step=choose',
    );
    await waitFor(() => expect(screen.getByTestId('supported-wizard')).toBeTruthy());
    expect(screen.queryByText("The installation's connectors")).toBeNull();
  });
});
