import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TSkill } from 'librechat-data-provider';
import { answer, entry, makeWorld, PERSON } from 'test/skillsLibrary';
import type { World } from 'test/skillsLibrary';
import { makeSkill } from 'test/itemFactories';
import { SkillBoxes, SkillLine, SkillNotice } from '../SkillReach';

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

let world: World;
const mockAnswer = (method: string, url: string, body?: never) => answer(world, method, url, body);
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (url: string) => mockAnswer('GET', url),
    post: (url: string, body: never) => mockAnswer('POST', url, body),
  },
}));

const full = (over: Partial<TSkill> = {}): TSkill => ({
  ...makeSkill({
    _id: 'l-1',
    name: 'paying-f24-from-fiscozen',
    source: 'deployment',
    sourceMetadata: { deployment: true, root: 'people', person: PERSON },
    ...over,
  }),
  body: 'Use when he asks to pay his F24s.',
  frontmatter: {},
});

/** Where the page is, so a spec sees when it leaves a skill. */
function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

const onPausedChange = jest.fn();
let paused = false;

function parts(skill: TSkill) {
  return (
    <>
      <SkillLine skill={skill} />
      <SkillNotice skill={skill} />
      <SkillBoxes skill={skill} paused={paused} onPausedChange={onPausedChange} />
      <Where />
    </>
  );
}

function show(skill: TSkill, lang = 'en', client?: QueryClient) {
  (globalThis as { __lang?: string }).__lang = lang;
  // The dates and numbers follow the language the page is in, as the words do.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('~/locales/i18n').default.language = lang;
  const queries = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queries}>
      <MemoryRouter initialEntries={[`/skills/${skill._id}`]}>{parts(skill)}</MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    ...view,
    client: queries,
    showAnother: (next: TSkill) =>
      view.rerender(
        <QueryClientProvider client={queries}>
          <MemoryRouter initialEntries={[`/skills/${skill._id}`]}>{parts(next)}</MemoryRouter>
        </QueryClientProvider>,
      ),
  };
}

/** "Arriva a", once the names it speaks in are read. */
async function reachBox() {
  await waitFor(() =>
    expect(screen.getByRole('region', { name: /^Arrives at$|^Arriva a$/ })).not.toHaveAttribute(
      'aria-busy',
      'true',
    ),
  );
  return screen.getByRole('region', { name: /^Arrives at$|^Arriva a$/ });
}

const posts = () => world.calls.filter((call) => call.method === 'POST');
const box = (name: string) => screen.getByRole('region', { name });

describe('a skill’s line, "Arriva a" and "Storia"', () => {
  beforeEach(() => {
    world = makeWorld();
  });

  it('says where the skill comes from, who wrote it and who changed it last, from the library’s history', async () => {
    show(full());
    expect(
      await screen.findByText(
        /^Yours · written by you on .+ · last changed by omp on devbox, 2 hours ago$/,
      ),
    ).toBeInTheDocument();
    // The history asked for is this skill's, at its largest page.
    expect(world.calls.map((call) => call.url)).toContain(
      '/api/tenant/library/history?name=paying-f24-from-fiscozen&limit=100',
    );
  });

  it('says it in Italian', async () => {
    show(full(), 'it');
    expect(
      await screen.findByText(
        /^Tua · scritta da te il .+ · ultima modifica da omp su devbox, .+ fa$/,
      ),
    ).toBeInTheDocument();
  });

  it('names what a learned skill, an agent’s, an assignment’s and an external one is', async () => {
    world.library.skills[2].origin = 'learned';
    world.history['drafting-gmail-replies'] = [entry({ actor: 'learner:u1/chat', op: 'create' })];
    const { unmount } = show(full({ _id: 'l-3', name: 'drafting-gmail-replies' }));
    expect(
      await screen.findByText(/^Learned from a chat · learned from a chat on /),
    ).toBeInTheDocument();
    unmount();

    world.history['speeding-up-slow-ci'] = [
      entry({ commit: '1'.repeat(40), actor: 'run:u1/abc', op: 'update' }),
      entry({ commit: '2'.repeat(40), actor: 'agent:u1/devbox/omp', op: 'create' }),
    ];
    const second = show(full({ _id: 'l-2', name: 'speeding-up-slow-ci' }));
    expect(
      await screen.findByText(
        /^From your coding tools · written by omp on devbox, .+ · last changed by an assignment, /,
      ),
    ).toBeInTheDocument();
    second.unmount();

    show(full({ _id: 'l-4', name: 'wrangler' }));
    expect(
      await screen.findByText(
        /^External · cloudflare · from the external source cloudflare, refreshed /,
      ),
    ).toBeInTheDocument();
  });

  it('says only what it knows when the history is longer than one page', async () => {
    world.history['paying-f24-from-fiscozen'] = Array.from({ length: 100 }, (_, index) =>
      entry({ commit: String(index).padStart(40, '0'), actor: 'agent:u1/devbox/omp' }),
    );
    show(full());
    const line = await screen.findByText(/^Yours · last changed by omp on devbox/);
    expect(line.textContent).not.toMatch(/written/);
  });

  it('shows the voices and the coding agents of a library skill, as the audience stands', async () => {
    show(full());
    const reach = await reachBox();
    expect(within(reach).getByRole('checkbox', { name: 'Vera' })).toBeChecked();
    expect(within(reach).getByRole('checkbox', { name: 'Acme' })).not.toBeChecked();
    expect(within(reach).getByRole('checkbox', { name: 'Yes' })).not.toBeChecked();
    // No machine to choose while no coding agent gets the skill.
    expect(
      within(reach).queryByRole('radio', { name: 'On every machine' }),
    ).not.toBeInTheDocument();
  });

  it('has the person’s pause inside Arrives at, as a state of it, and asks for it through the page', async () => {
    paused = false;
    onPausedChange.mockReset();
    show(full());
    const reach = await reachBox();
    expect(within(reach).getByRole('radio', { name: 'On' })).toBeChecked();

    fireEvent.click(within(reach).getByRole('radio', { name: 'Paused for me' }));
    expect(onPausedChange).toHaveBeenCalledWith(true);
  });

  it('shows the chosen destinations off while the skill is paused, and says nothing arrives', async () => {
    paused = true;
    show(full());
    const reach = await reachBox();

    expect(within(reach).getByRole('radio', { name: 'Paused for me' })).toBeChecked();
    expect(within(reach).getByText(/Paused only for you/)).toBeInTheDocument();
    expect(within(reach).getByRole('checkbox', { name: 'Vera' })).toBeChecked();
    expect(within(reach).getByRole('checkbox', { name: 'Vera' })).toBeDisabled();
    paused = false;
  });

  it('writes the voices through the audience route, only the voices', async () => {
    show(full());
    const reach = await reachBox();
    fireEvent.click(within(reach).getByRole('checkbox', { name: 'Acme' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({
      method: 'POST',
      url: '/api/tenant/library/skills/paying-f24-from-fiscozen/audience',
      body: { voices: ['chat', 'acme'], why: 'Chosen on the Skills page' },
    });
    await waitFor(() =>
      expect(within(reach).getByRole('checkbox', { name: 'Acme' })).toBeChecked(),
    );

    fireEvent.click(within(reach).getByRole('checkbox', { name: 'Vera' }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body).toEqual({ voices: ['acme'], why: 'Chosen on the Skills page' });
    expect(world.library.skills[0].audience.voices).toEqual(['acme']);
  });

  it('writes the coding agents, and every machine or some machines', async () => {
    show(full());
    const reach = await reachBox();
    fireEvent.click(within(reach).getByRole('checkbox', { name: 'Yes' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body).toEqual({ agents: true, why: 'Chosen on the Skills page' });

    // Every machine is the choice made; picking "Only on" writes nothing until a machine is ticked.
    const every = await within(reach).findByRole('radio', { name: 'On every machine' });
    expect(every).toBeChecked();
    fireEvent.click(within(reach).getByRole('radio', { name: 'Only on' }));
    expect(posts()).toHaveLength(1);
    expect(within(reach).getByRole('checkbox', { name: 'devbox' })).not.toBeChecked();
    expect(within(reach).getByRole('checkbox', { name: 'portatile' })).not.toBeChecked();
    // A disconnected machine is not one to choose.
    expect(within(reach).queryByRole('checkbox', { name: 'mac' })).not.toBeInTheDocument();

    fireEvent.click(within(reach).getByRole('checkbox', { name: 'portatile' }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].body).toEqual({ machines: ['portatile'], why: 'Chosen on the Skills page' });

    fireEvent.click(within(reach).getByRole('checkbox', { name: 'devbox' }));
    await waitFor(() => expect(posts()).toHaveLength(3));
    expect(posts()[2].body).toEqual({
      machines: ['portatile', 'devbox'],
      why: 'Chosen on the Skills page',
    });

    // Taking the last machine away is every machine again, never "no machine".
    fireEvent.click(within(reach).getByRole('checkbox', { name: 'portatile' }));
    await waitFor(() => expect(posts()).toHaveLength(4));
    fireEvent.click(within(reach).getByRole('checkbox', { name: 'devbox' }));
    await waitFor(() => expect(posts()).toHaveLength(5));
    expect(posts()[4].body).toEqual({ machines: null, why: 'Chosen on the Skills page' });
    await waitFor(() =>
      expect(within(reach).getByRole('radio', { name: 'On every machine' })).toBeChecked(),
    );
  });

  it('offers no choice of computers when one is connected and the skill is on all', async () => {
    world.machines.machines = world.machines.machines.slice(0, 1);
    show(full({ _id: 'l-4', name: 'wrangler' }));
    const reach = await reachBox();
    expect(within(reach).getByRole('checkbox', { name: 'Yes' })).toBeChecked();
    expect(
      within(reach).queryByRole('radio', { name: 'On every machine' }),
    ).not.toBeInTheDocument();
  });

  it('keeps the choice for a narrowed skill, and removes a disconnected computer without its id', async () => {
    world.machines.machines = world.machines.machines.slice(0, 1);
    world.library.skills[0].audience = { voices: ['chat'], agents: true, machines: ['old-attic'] };
    show(full());
    const reach = await reachBox();
    expect(reach).toHaveTextContent('Coding tools only on a disconnected computer');
    expect(reach).not.toHaveTextContent('old-attic');
    // What unticking does is said before the click.
    expect(reach).toHaveTextContent(
      'Unticking it sends the skill to your coding tools on every computer.',
    );

    fireEvent.click(within(reach).getByRole('checkbox', { name: 'A disconnected computer' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body).toEqual({ machines: null, why: 'Chosen on the Skills page' });
  });

  it('keeps a hidden id in sight when a refresh of the computers fails', async () => {
    world.library.skills[0].audience = {
      voices: ['chat'],
      agents: true,
      machines: ['devbox', 'old-attic'],
    };
    const { client } = show(full());
    const reach = await reachBox();
    world.failures['GET /api/machines'] = { status: 502, message: 'down' };
    await client.refetchQueries();

    fireEvent.click(within(reach).getByRole('checkbox', { name: 'devbox' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body).toMatchObject({ machines: ['old-attic'] });
    expect(within(reach).getByRole('checkbox', { name: 'A disconnected computer' })).toBeChecked();
  });

  it('says a change came from a disconnected computer, never its id', async () => {
    world.history['paying-f24-from-fiscozen'] = [
      entry({ commit: '1'.repeat(40), actor: 'agent:u1/old-attic/omp', op: 'update' }),
      entry({ commit: '2'.repeat(40), actor: 'agent:u1/old-attic/omp', op: 'create' }),
    ];
    show(full());
    expect(
      await screen.findByText(
        /written by omp on a disconnected computer, .+ · last changed by omp on a disconnected computer/,
      ),
    ).toBeInTheDocument();
    const history = await screen.findByRole('region', { name: 'History' });
    expect(history).toHaveTextContent('Changed by omp on a disconnected computer');
    expect(document.body).not.toHaveTextContent('old-attic');
  });

  it('takes the change back and says why when the service refuses it', async () => {
    world.failures['POST /api/tenant/library/skills/paying-f24-from-fiscozen/audience'] = {
      status: 400,
      message: 'the audience was refused',
      problems: ['a skill needs a voice or the coding agents'],
    };
    show(full());
    const reach = await reachBox();
    fireEvent.click(within(reach).getByRole('checkbox', { name: 'Vera' }));
    expect(await within(reach).findByRole('alert')).toHaveTextContent('a skill needs a voice');
    await waitFor(() =>
      expect(within(reach).getByRole('checkbox', { name: 'Vera' })).toBeChecked(),
    );
  });

  it('lets the audience of an external skill be chosen while its text is its source’s', async () => {
    show(full({ _id: 'l-4', name: 'wrangler' }));
    const reach = await reachBox();
    expect(within(reach).getByRole('checkbox', { name: 'Yes' })).toBeChecked();
    fireEvent.click(within(reach).getByRole('checkbox', { name: 'Vera' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].url).toBe('/api/tenant/library/skills/wrangler/audience');
  });

  it('says in words who gets a product skill and a team skill, and offers no choice', async () => {
    show(
      full({
        _id: 'p-shared',
        name: 'filing-linear-issues',
        sourceMetadata: { deployment: true, root: 'shared' },
      }),
    );
    const reach = await reachBox();
    expect(reach).toHaveTextContent('Voices and coding tools');
    expect(within(reach).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(
      screen.getByText(/^Product · built into the product, for everyone$/),
    ).toBeInTheDocument();
    // No history: it is not in the person's library.
    expect(screen.queryByRole('region', { name: 'History' })).not.toBeInTheDocument();
    expect(world.calls.some((call) => call.url.includes('/history'))).toBe(false);
  });

  it('shows a role that does not write the library the audience in words only', async () => {
    world.library.canWrite = false;
    show(full());
    const reach = await reachBox();
    await waitFor(() => expect(reach).toHaveTextContent('Voice Vera'));
    expect(within(reach).queryByRole('checkbox')).not.toBeInTheDocument();
    const history = await screen.findByRole('region', { name: 'History' });
    await within(history).findByText(/Changed by omp on devbox/);
    expect(within(history).queryByRole('button', { name: /Undo/ })).not.toBeInTheDocument();
  });

  it('lists the history with who and why, and an Undo on each change that undoes that commit', async () => {
    show(full());
    const history = await screen.findByRole('region', { name: 'History' });
    const rows = await within(history).findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Changed by omp on devbox');
    expect(rows[0]).toHaveTextContent('“added the summary step”');
    expect(rows[1]).toHaveTextContent('Written by you');

    fireEvent.click(within(rows[0]).getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({
      method: 'POST',
      url: '/api/tenant/library/undo',
      body: { commit: 'b'.repeat(40), why: 'Undone on the Skills page' },
    });
    // The library is read again after an undo.
    await waitFor(() =>
      expect(
        world.calls.filter((call) => call.url === '/api/tenant/library/skills').length,
      ).toBeGreaterThan(1),
    );
    expect(within(history).getAllByRole('button', { name: /Undo/ })).toHaveLength(2);
  });

  it('shows what the service said when an undo does not apply', async () => {
    world.failures['POST /api/tenant/library/undo'] = {
      status: 400,
      message: 'the undo does not apply cleanly',
    };
    show(full());
    const history = await screen.findByRole('region', { name: 'History' });
    const rows = await within(history).findAllByRole('listitem');
    fireEvent.click(within(rows[1]).getByRole('button', { name: /Undo/ }));
    expect(await within(history).findByRole('alert')).toHaveTextContent(
      'the undo does not apply cleanly',
    );
  });

  it('says the skills service could not be reached, and invents no origin, audience or history', async () => {
    world.failures['GET /api/tenant/library/skills'] = {
      status: 502,
      message: 'the skills service is not answering',
    };
    show(full());
    expect(await screen.findByText(/The skills service could not be reached/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Arrives at' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'History' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Yours/)).not.toBeInTheDocument();
    expect(world.calls.some((call) => call.url.includes('/history'))).toBe(false);
  });

  it('shows no notice when the library is not on at all', async () => {
    world.failures['GET /api/tenant/library/skills'] = { status: 404, message: 'not found' };
    show(full());
    await waitFor(() =>
      expect(world.calls.some((call) => call.url === '/api/tenant/library/skills')).toBe(true),
    );
    expect(screen.queryByText(/could not be reached/)).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Arrives at' })).not.toBeInTheDocument();
  });

  it('refreshes the head’s own skill queries after an undo: the list, the skill and its files', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keys = [
      [QueryKeys.skills, 'infinite', '', '', 20],
      [QueryKeys.skill, 'l-1'],
      [QueryKeys.skillFiles, 'l-1'],
    ];
    for (const key of keys) {
      client.setQueryData(key, { seeded: true });
    }
    show(full(), 'en', client);
    const history = await screen.findByRole('region', { name: 'History' });
    const rows = await within(history).findAllByRole('listitem');
    fireEvent.click(within(rows[0]).getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    await waitFor(() => {
      for (const key of keys) {
        expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      }
    });
    expect(screen.getByTestId('where')).toHaveTextContent('/skills/l-1');
  });

  it('leaves the skill when the undo takes it away, and forgets what it held', async () => {
    world.undoDeletes = 'paying-f24-from-fiscozen';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData([QueryKeys.skill, 'l-1'], { seeded: true });
    client.setQueryData([QueryKeys.skillFiles, 'l-1'], { seeded: true });
    show(full(), 'en', client);
    const history = await screen.findByRole('region', { name: 'History' });
    const rows = await within(history).findAllByRole('listitem');
    fireEvent.click(within(rows[1]).getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/skills$/));
    expect(client.getQueryData([QueryKeys.skill, 'l-1'])).toBeUndefined();
    expect(client.getQueryData([QueryKeys.skillFiles, 'l-1'])).toBeUndefined();
  });

  it('does not carry an error or a half-made choice over to the next skill shown', async () => {
    world.failures['POST /api/tenant/library/skills/paying-f24-from-fiscozen/audience'] = {
      status: 400,
      message: 'the audience was refused',
    };
    const view = show(full());
    let reach = await reachBox();
    fireEvent.click(within(reach).getByRole('checkbox', { name: 'Vera' }));
    expect(await within(reach).findByRole('alert')).toHaveTextContent('the audience was refused');

    view.showAnother(full({ _id: 'l-2', name: 'speeding-up-slow-ci' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    reach = await reachBox();
    expect(within(reach).getByRole('checkbox', { name: 'Yes' })).toBeChecked();
    expect(within(reach).getByRole('checkbox', { name: 'Vera' })).not.toBeChecked();
  });

  it('speaks Italian: "Arriva a", "Storia" and "Annulla"', async () => {
    show(full(), 'it');
    const reach = await reachBox();
    expect(within(reach).getByRole('checkbox', { name: 'Sì' })).toBeInTheDocument();
    const history = box('Storia');
    const rows = await within(history).findAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Modificata da omp su devbox');
    expect(within(rows[0]).getByRole('button', { name: /Annulla/ })).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent('"added the summary step"');
  });
});
