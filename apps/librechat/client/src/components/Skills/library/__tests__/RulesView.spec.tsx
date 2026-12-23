import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { answer, entry, makeWorld } from 'test/skillsLibrary';
import type { World } from 'test/skillsLibrary';
import type { TextProposal } from '../model';
import RulesView from '../RulesView';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      ((globalThis as { __lang?: string }).__lang === 'it' ? it : en)[key]?.replace(
        /\{\{(\w+)\}\}/g,
        (_m: string, name: string) => String(values?.[name] ?? ''),
      ) ?? key,
  };
});
jest.mock('~/components/Loading', () => ({
  Loading: ({ label }: { label: string }) => <div role="status">{label}</div>,
}));
jest.mock('~/components/Skills/display/SkillState', () => ({
  __esModule: true,
  default: ({ title }: { title: string }) => <div role="alert">{title}</div>,
}));

let world: World;
const mockAnswer = (method: string, url: string, body?: never) => answer(world, method, url, body);
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (url: string) => mockAnswer('GET', url),
    post: (url: string, body: never) => mockAnswer('POST', url, body),
    put: (url: string, body: never) => mockAnswer('PUT', url, body),
  },
}));

function show(path = '/skills/rules', lang = 'en') {
  (globalThis as { __lang?: string }).__lang = lang;
  // The dates and numbers follow the language the page is in, as the words do.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('~/locales/i18n').default.language = lang;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <RulesView />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const writes = (method: string) => world.calls.filter((call) => call.method === method);
/** The text is read formatted; Edit opens its editor. */
const edit = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  return screen.getByRole('textbox', { name });
};
const tab = (name: string | RegExp) => screen.getByRole('tab', { name });

describe('the always-on rules in the Skills page', () => {
  beforeEach(() => {
    world = makeWorld();
  });

  it('says how much of the always-on budget the text uses, against its limit', async () => {
    show();
    expect(await screen.findByRole('article', { name: 'Always-on rules' })).toBeInTheDocument();
    expect(
      await screen.findByText(/in every session · 5,900 of 8,000 tokens$/),
    ).toBeInTheDocument();
    const meter = screen.getByRole('meter');
    expect(meter).toHaveAttribute('aria-valuenow', '5900');
    expect(meter).toHaveAttribute('aria-valuemax', '8000');
  });

  it('has a tab for the proposals with their count, the three files and one per machine', async () => {
    show();
    await screen.findByRole('tablist');
    await waitFor(() =>
      expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
        'Proposals1',
        'Who you are',
        'Rules',
        'How to write',
        'Notes of devbox',
        'Notes of portatile',
      ]),
    );
  });

  it('puts the proposals count in the tab’s name, so it is read with the tab', async () => {
    show();
    expect(await screen.findByRole('tab', { name: 'Proposals, 1 waiting' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Rules' })).toBeInTheDocument();
  });

  it('opens on the proposals when there are some, with who proposed it, why, the diff and the two decisions', async () => {
    show();
    const card = await screen.findByRole('article', { name: 'Proposal for Rules' });
    expect(tab('Proposals, 1 waiting')).toHaveAttribute('aria-selected', 'true');
    expect(card).toHaveTextContent(/Proposed by omp on devbox, 1 hour ago · Rules/);
    expect(card).toHaveTextContent(
      '“Deploying to staging costs little and is redone in a minute.”',
    );
    const lines = within(card)
      .getAllByText(/Never push|Ask before/)
      .map((node) => [node.parentElement?.getAttribute('data-diff'), node.textContent]);
    expect(lines).toEqual([
      ['same', 'Never push to main.'],
      ['del', 'Ask before deploying.'],
      ['add', 'Ask before deploying to production.'],
    ]);
    expect(within(card).getByRole('button', { name: 'Apply' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Refuse' })).toBeInTheDocument();
  });

  it('applies a proposal with the person’s yes, and the proposal leaves the list', async () => {
    show();
    const card = await screen.findByRole('article', { name: 'Proposal for Rules' });
    fireEvent.click(within(card).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(writes('POST')).toHaveLength(1));
    expect(writes('POST')[0]).toEqual({
      method: 'POST',
      url: '/api/tenant/library/proposals/0123456789ab',
      body: { decision: 'approve', why: 'Applied on the Skills page' },
    });
    expect(await screen.findByText(/No proposal is waiting/)).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /^Proposal for/ })).not.toBeInTheDocument();
    // The proposals and the rules are read again: the count is gone from the tab.
    await waitFor(() => expect(tab('Proposals')).toBeInTheDocument());
  });

  it('refuses a proposal with the person’s no', async () => {
    show();
    const card = await screen.findByRole('article', { name: 'Proposal for Rules' });
    fireEvent.click(within(card).getByRole('button', { name: 'Refuse' }));
    await waitFor(() => expect(writes('POST')).toHaveLength(1));
    expect(writes('POST')[0].body).toEqual({
      decision: 'refuse',
      why: 'Refused on the Skills page',
    });
    expect(await screen.findByText(/No proposal is waiting/)).toBeInTheDocument();
  });

  it('shows why a proposal could not be applied, as the service said it, and keeps it', async () => {
    world.failures['POST /api/tenant/library/proposals/0123456789ab'] = {
      status: 400,
      message: 'the proposal no longer applies',
      problems: ['the text it replaces is no longer in the file'],
    };
    show();
    const card = await screen.findByRole('article', { name: 'Proposal for Rules' });
    fireEvent.click(within(card).getByRole('button', { name: 'Apply' }));
    expect(await within(card).findByRole('alert')).toHaveTextContent(
      /the proposal no longer applies.*the text it replaces is no longer in the file/s,
    );
    expect(within(card).getByRole('button', { name: 'Apply' })).toBeEnabled();
  });

  it('names a proposal for a machine’s notes by the machine', async () => {
    world.proposals[0] = {
      ...(world.proposals[0] as TextProposal),
      target: 'machines/devbox/notes.md',
      by: 'run:u1/abc',
    };
    show();
    const card = await screen.findByRole('article', { name: 'Proposal for Notes of devbox' });
    expect(card).toHaveTextContent('Proposed by an assignment');
  });

  it('shows a tool fix by its file, the patch the run made and the change to make, and its yes only records it', async () => {
    world.proposals = [
      {
        id: '0123456789ab',
        kind: 'tool',
        voice: 'chat',
        file: 'tools/make-caption.js',
        patch: 'rewrote tmp/caption.txt: text.replace("#rental", "#garage")',
        change:
          'Pick the hashtags from the kind of listing, and stop with a message for a kind it has none for.',
        why: 'the voice replaced the tags by hand',
        by: 'learner:u1/chat',
        createdAt: new Date(Date.now() - 3_600_000).toISOString(),
        state: 'open',
      },
    ];
    show();
    const card = await screen.findByRole('article', {
      name: 'Proposal to fix tools/make-caption.js',
    });
    expect(card).toHaveTextContent('Proposed from a chat, 1 hour ago');
    expect(card).toHaveTextContent('tools/make-caption.js');
    expect(card).toHaveTextContent('text.replace("#rental", "#garage")');
    expect(card).toHaveTextContent('Pick the hashtags from the kind of listing');
    expect(within(card).queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: 'I changed it' }));
    await waitFor(() => expect(writes('POST')).toHaveLength(1));
    expect(writes('POST')[0].url).toBe('/api/tenant/library/proposals/0123456789ab');
    expect(writes('POST')[0].body).toMatchObject({ decision: 'approve' });
    expect(await screen.findByText(/No proposal is waiting/)).toBeInTheDocument();
  });

  it('opens on the rules when no proposal waits, and says so on the proposals tab', async () => {
    world.proposals = [];
    show();
    await screen.findByRole('tablist');
    await waitFor(() => expect(tab('Rules')).toHaveAttribute('aria-selected', 'true'));
    expect(await screen.findByRole('region', { name: 'Rules' })).toHaveTextContent(
      'Never push to main. Ask before deploying.',
    );
    fireEvent.click(tab('Proposals'));
    expect(screen.getByText(/No proposal is waiting/)).toBeInTheDocument();
  });

  it('reads each file formatted, and Edit opens its editor: Save is off until the text changes', async () => {
    world.proposals = [];
    show('/skills/rules?tab=profile');
    expect(await screen.findByRole('region', { name: 'Who you are' })).toHaveTextContent(
      'I am a fractional CTO.',
    );
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    const editor = await edit('Who you are');
    expect(editor).toHaveValue('I am a fractional CTO.\n');
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();

    fireEvent.change(editor, { target: { value: 'I am a fractional CTO in Milan.\n' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(writes('PUT')).toHaveLength(1));
    expect(writes('PUT')[0]).toEqual({
      method: 'PUT',
      url: '/api/tenant/library/rules/profile.md',
      body: { text: 'I am a fractional CTO in Milan.\n', why: 'Edited on the Skills page' },
    });
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(world.rules.files.profile).toBe('I am a fractional CTO in Milan.\n');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveFocus();
    await edit('Who you are');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveFocus();
    expect(screen.getByText(/Saving changes the next answer of every voice/)).toBeInTheDocument();
  });

  it('keeps the text and says why when a save is refused', async () => {
    world.proposals = [];
    world.failures['PUT /api/tenant/library/rules/writing.md'] = {
      status: 400,
      message: 'the text was refused',
      problems: ['it contains an email address'],
    };
    show('/skills/rules?tab=writing');
    const editor = await edit('How to write');
    fireEvent.change(editor, { target: { value: 'Write short, always.\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /the text was refused.*email address/s,
    );
    expect(editor).toHaveValue('Write short, always.\n');
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
  });

  it('shows each file’s own history, asked of the service for that file, an applied proposal’s among it', async () => {
    world.proposals = [];
    world.history['file:rules/rules.md'] = [
      entry({
        commit: '1'.repeat(40),
        subject: 'rules(people/u1): approve 0123456789ab',
        op: 'approve',
        actor: 'person:u1',
        target: 'rules/rules.md',
      }),
      entry({
        commit: '2'.repeat(40),
        subject: 'rules(people/u1/rules/rules.md): update',
        op: 'rules',
        why: 'Edited on the Skills page',
        target: 'rules/rules.md',
      }),
    ];
    show('/skills/rules?tab=rules');
    const history = await screen.findByRole('region', { name: 'History' });
    const rows = await within(history).findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Proposal applied by you');
    expect(rows[1]).toHaveTextContent('Text changed by you');
    expect(rows[1]).toHaveTextContent('“Edited on the Skills page”');
    expect(within(history).queryByRole('button')).not.toBeInTheDocument();
    expect(world.calls.map((call) => call.url)).toContain(
      '/api/tenant/library/history?file=rules%2Frules.md&limit=10',
    );
  });

  it('edits one machine’s notes, saves them to that machine, and reads that machine’s history', async () => {
    world.proposals = [];
    world.history['file:machines/devbox/notes.md'] = [
      entry({
        subject: 'rules(people/u1/machines/devbox/notes.md): update',
        op: 'notes',
        machine: 'devbox',
        target: 'machines/devbox/notes.md',
      }),
    ];
    show('/skills/rules?tab=machine%3Adevbox');
    const editor = await edit('Notes of devbox');
    expect(editor).toHaveValue('Only 4 GB of memory here.\n');
    expect(
      screen.getByText(/What your coding tools on devbox read in every session/),
    ).toBeInTheDocument();
    expect(world.calls.map((call) => call.url)).toContain(
      '/api/tenant/library/history?file=machines%2Fdevbox%2Fnotes.md&limit=10',
    );
    expect(
      await within(screen.getByRole('region', { name: 'History' })).findByText(
        /Text changed by you/,
      ),
    ).toBeInTheDocument();
    fireEvent.change(editor, { target: { value: 'Only 4 GB, and no Docker.\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(writes('PUT')).toHaveLength(1));
    expect(writes('PUT')[0]).toEqual({
      method: 'PUT',
      url: '/api/tenant/library/machines/devbox/notes',
      body: { text: 'Only 4 GB, and no Docker.\n', why: 'Edited on the Skills page' },
    });
    expect(world.notes.devbox).toBe('Only 4 GB, and no Docker.\n');
    expect(
      screen.getByText(/Saving changes the next session of every coding tool on devbox/),
    ).toBeInTheDocument();
  });

  it('names a proposal from and for a disconnected computer without its id', async () => {
    world.proposals[0] = {
      ...world.proposals[0],
      target: 'machines/old-attic/notes.md',
      by: 'agent:u1/old-attic/omp',
    } as never;
    show();
    const card = await screen.findByRole('article', {
      name: 'Proposal for Notes of a disconnected computer',
    });
    expect(card).toHaveTextContent('Proposed by omp on a disconnected computer');
    expect(card).not.toHaveTextContent('old-attic');
  });

  it('chooses a tab and keeps it in the address', async () => {
    show();
    await screen.findByRole('tablist');
    fireEvent.click(tab('How to write'));
    expect(await screen.findByRole('region', { name: 'How to write' })).toHaveTextContent(
      'Write short.',
    );
    expect(tab('How to write')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tab('How to write'), { key: 'ArrowRight' });
    expect(tab('Notes of devbox')).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('region', { name: 'Notes of devbox' })).toBeInTheDocument();
  });

  it('only reads for a role that does not write the library: no Save, no Apply, no Refuse', async () => {
    world.library.canWrite = false;
    show();
    const card = await screen.findByRole('article', { name: 'Proposal for Rules' });
    expect(within(card).queryByRole('button')).not.toBeInTheDocument();
    fireEvent.click(tab('Rules'));
    expect(await screen.findByRole('region', { name: 'Rules' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getByText(/Your role reads these texts/)).toBeInTheDocument();
  });

  it('says so when the library is not on in this installation', async () => {
    world.failures['GET /api/tenant/library/skills'] = { status: 404, message: 'not found' };
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('The rules are not available');
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it('says the service could not be reached, apart from the library not being on, and offers Try again', async () => {
    world.failures['GET /api/tenant/library/skills'] = {
      status: 502,
      message: 'the skills service is not answering',
    };
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The skills service could not be reached',
    );
    expect(screen.queryByText('The rules are not available')).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Always-on rules' })).toBeInTheDocument();

    delete world.failures['GET /api/tenant/library/skills'];
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('tablist')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('speaks Italian: the title, the tabs and the decisions', async () => {
    show('/skills/rules', 'it');
    expect(
      await screen.findByRole('article', { name: 'Regole sempre attive' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Proposte, 1 in attesa' })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
        'Proposte1',
        'Chi sei',
        'Regole',
        'Come scrivere',
        'Note di devbox',
        'Note di portatile',
      ]),
    );
    const card = await screen.findByRole('article', { name: 'Proposta per Regole' });
    expect(card).toHaveTextContent('Proposta da omp su devbox');
    expect(within(card).getByRole('button', { name: 'Applica' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Rifiuta' })).toBeInTheDocument();
    expect(await screen.findByText(/5\.?900 di 8\.?000 token/)).toBeInTheDocument();
  });
});
