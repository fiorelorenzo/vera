import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AddDialog } from '../models/AddDialog';
import type { SettingsState } from '../types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const plural =
        typeof values?.count === 'number'
          ? strings[`${key}_${values.count === 1 ? 'one' : 'other'}`]
          : undefined;
      return (plural ?? strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  };
});

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    put: (...args: unknown[]) => mockPut(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const KEY = 'sk-add-flow-secret-777';
const START = { state: 'st_1', url: 'https://plan.example/authorize?x=1', expiresIn: 300 };
const PAGE = 'http://localhost:54545/callback?code=abc&state=st_1';

const state = (): SettingsState => ({
  revision: 'rev-7',
  config: {
    voices: [],
    servers: [],
    credentials: { ANTHROPIC_API_KEY: 'a.secret' },
    roles: [
      { name: 'Admins', admin: true },
      { name: 'Staff', models: ['claude/claude-opus-5'] },
    ],
    models: {
      providers: [
        {
          id: 'claude',
          kind: 'anthropic',
          label: 'Claude',
          models: [{ id: 'claude-opus-5', label: 'Opus' }],
        },
      ],
    },
  },
  credentials: [],
  jobs: [],
  capabilities: ['settings.read', 'settings.write', 'credentials.write', 'users.manage'],
});

const ACCOUNT = {
  id: 'codex-ada.json',
  service: 'codex',
  label: 'Ada ChatGPT',
  email: 'ada@example.com',
  state: 'ok',
  addedAt: '2026-10-20T09:00:00.000Z',
  mine: true,
  given: true,
  owner: { id: 'u1', name: 'root@example.com' },
  name: null,
  grants: [{ who: 'root@example.com', models: ['*'] }],
  windows: [],
};

const PLAN_MODELS = {
  service: 'codex',
  ok: true,
  models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }, { id: 'gpt-5-mini' }, { id: 'gpt-5' }],
};

type Props = React.ComponentProps<typeof AddDialog>;
const setup = (over: Partial<Props> = {}) => {
  const onClose = jest.fn();
  const onJob = jest.fn();
  const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
  const view = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } }, logger: quiet })}
    >
      <AddDialog
        state={state()}
        canKeys
        canGive
        canWrite
        people={['bo@example.com', 'cy@example.com']}
        proxy="up"
        blocked={false}
        onClose={onClose}
        onJob={onJob}
        {...over}
      />
    </QueryClientProvider>,
  );
  return { ...view, onClose, onJob };
};

/** What the service answers, by address; a test overrides one by assigning to `answers`. */
let answers: Record<string, unknown>;
const reply = (url: string) => {
  for (const [part, value] of Object.entries(answers)) {
    if (url.includes(part)) return Promise.resolve(value);
  }
  return Promise.reject(new Error(`no answer for ${url}`));
};

beforeEach(() => {
  jest.clearAllMocks();
  for (const fn of [mockGet, mockPost, mockPut, mockDelete]) fn.mockReset();
  answers = {
    '/sign-in/complete': { status: 'ok', accountId: ACCOUNT.id },
    '/sign-in/confirm': { status: 'ok', accountId: ACCOUNT.id },
    '/accounts/sign-in': START,
    '/models/plan': PLAN_MODELS,
    '/changes': { job: { id: 'job-9' } },
  };
  mockPost.mockImplementation((url: string) => reply(url));
  mockGet.mockImplementation((url: string) =>
    Promise.resolve(
      url.includes('/sign-in')
        ? { status: 'ok' }
        : {
            proxy: { state: 'up' },
            services: [],
            accounts: [ACCOUNT],
            people: ['bo@example.com', 'cy@example.com'],
          },
    ),
  );
  mockPut.mockResolvedValue({ ok: true });
  mockDelete.mockResolvedValue({ ok: true });
  window.open = jest.fn();
});

const dialog = () => screen.getByRole('dialog');
const card = (name: string) => screen.getByRole('radio', { name: new RegExp(`^${name}`) });
const button = (name: string) => within(dialog()).getByRole('button', { name });
const next = () => fireEvent.click(button('Next'));
const typed = (label: string, value: string) =>
  fireEvent.change(within(dialog()).getByLabelText(label), { target: { value } });

/** Chooses a plan, signs in and pastes the address back: the dialog ends on the plan's last step. */
const signInTo = async (plan: string, over: Record<string, unknown> = {}) => {
  Object.assign(answers, over);
  fireEvent.click(card(plan));
  next();
  await within(dialog()).findByRole('button', { name: 'Open sign-in page' });
  typed('2. Paste the address it ends on', PAGE);
  fireEvent.click(button('Connect'));
};

describe('what do you connect', () => {
  it('offers the plans first and the keys after, as cards and never a drop-down, without the operator-only kind', () => {
    setup();
    expect(document.querySelector('select')).toBeNull();
    const names = screen
      .getAllByRole('radio')
      .map((radio) => radio.closest('label')?.textContent ?? '');
    expect(names).toHaveLength(8);
    expect(names[0]).toContain('Claude plan');
    expect(names[1]).toContain('ChatGPT plan');
    expect(names.slice(2).join('|')).toContain('Another service');
    expect(names.join('|')).not.toContain('gateway');
    expect(dialog()).toHaveTextContent('Step 1 of 3');
    expect(button('Next')).toBeDisabled();
  });

  it('always lets a plan be connected again, and says "Already added" or "share one connection" only on keys', () => {
    setup();
    // A key of Anthropic is there, which excludes a Claude *provider* but never a Claude plan *account*.
    expect(card('Claude plan')).toBeEnabled();
    expect(card('Claude plan').closest('label')?.textContent).not.toContain('Already added');
    expect(card('ChatGPT plan')).toBeEnabled();
    expect(card('Anthropic')).toBeDisabled();
    expect(card('Anthropic').closest('label')?.textContent).toContain('Already added');
    expect(card('Google Cloud Vertex')).toBeDisabled();
    expect(card('Google Cloud Vertex').closest('label')?.textContent).toContain(
      'share one connection',
    );
    expect(card('OpenAI')).toBeEnabled();
  });

  it('draws no plan card at all where the head has no subscription proxy', () => {
    setup({ proxy: 'absent' });
    expect(screen.queryByRole('radio', { name: /^Claude plan/ })).toBeNull();
    expect(screen.queryByRole('radio', { name: /^ChatGPT plan/ })).toBeNull();
    expect(screen.getAllByRole('radio')).toHaveLength(6);
  });

  it('says in words why a plan cannot be added while the proxy is down or off', () => {
    const { unmount } = setup({ proxy: 'down' });
    expect(card('Claude plan')).toBeDisabled();
    expect(card('Claude plan').closest('label')?.textContent).toContain('is not answering');
    unmount();
    setup({ proxy: 'off' });
    expect(card('ChatGPT plan')).toBeDisabled();
    expect(card('ChatGPT plan').closest('label')?.textContent).toContain('not turned on');
  });

  it('disables every key card with the reason while other edits wait, and keeps the plans open', () => {
    setup({ blocked: true });
    expect(card('OpenAI')).toBeDisabled();
    expect(card('OpenAI').closest('label')?.textContent).toContain(
      'Save or discard your other changes first',
    );
    expect(card('Amazon Bedrock')).toBeDisabled();
    expect(card('ChatGPT plan')).toBeEnabled();
  });

  it('disables a key card that needs a key without the permission to manage keys', () => {
    setup({ canKeys: false });
    expect(card('OpenAI')).toBeDisabled();
    expect(card('OpenAI').closest('label')?.textContent).toContain('manage keys');
    expect(card('Amazon Bedrock')).toBeEnabled();
  });
});

describe('connecting a plan account and giving it', () => {
  it('walks cards, then open and paste on one step, then Give it to, and sends exactly the people ticked', async () => {
    const { onClose, onJob } = setup();
    fireEvent.click(card('ChatGPT plan'));
    next();
    await within(dialog()).findByRole('button', { name: 'Open sign-in page' });
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/accounts/sign-in', { service: 'codex' });
    expect(dialog()).toHaveTextContent('Step 2 of 3');
    expect(dialog()).toHaveTextContent('1. Open the sign-in page');

    fireEvent.click(button('Open sign-in page'));
    expect(window.open).toHaveBeenCalledWith(START.url, '_blank', 'noopener,noreferrer');
    expect(button('Connect')).toBeDisabled();
    typed('2. Paste the address it ends on', 'hello');
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('does not look like an address');
    expect(button('Connect')).toBeDisabled();
    typed('2. Paste the address it ends on', 'http://localhost:54545/callback?code=abc&state=zzz');
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('another sign-in');
    typed('2. Paste the address it ends on', PAGE);
    expect(within(dialog()).queryByRole('alert')).toBeNull();
    fireEvent.click(button('Connect'));

    expect(await within(dialog()).findByText('ChatGPT plan, ada@example.com, works')).toBeTruthy();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/accounts/sign-in/complete', {
      state: 'st_1',
      redirectUrl: PAGE,
    });
    expect(dialog()).toHaveTextContent('Step 3 of 3');

    // Nobody is given it until someone is ticked, and the page says so in words.
    const bo = within(dialog()).getByRole('checkbox', { name: 'bo@example.com' });
    const cy = within(dialog()).getByRole('checkbox', { name: 'cy@example.com' });
    expect(bo).not.toBeChecked();
    expect(cy).not.toBeChecked();
    expect(dialog()).toHaveTextContent('Nobody is chosen: no chat will spend this account.');
    expect(dialog()).toHaveTextContent('The account is given to nobody yet');

    fireEvent.click(cy);
    typed('Add someone else by email', 'Di@Example.com');
    fireEvent.click(button('Add'));
    expect(within(dialog()).getByRole('checkbox', { name: 'di@example.com' })).toBeChecked();
    expect(dialog()).not.toHaveTextContent('Nobody is chosen');
    fireEvent.click(button('Finish'));

    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut).toHaveBeenCalledWith('/api/tenant/accounts/codex-ada.json/access', {
      grants: [
        { who: 'cy@example.com', models: ['*'] },
        { who: 'di@example.com', models: ['*'] },
      ],
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onJob).not.toHaveBeenCalled();
    // No model was ticked: no provider is made for the plan.
    expect(mockPost).not.toHaveBeenCalledWith('/api/tenant/settings/changes', expect.anything());
  });

  it('sends an empty list too, which means nobody, since the account starts held by the one who signed in', async () => {
    const { onClose } = setup();
    await signInTo('ChatGPT plan');
    await within(dialog()).findByText('ChatGPT plan, ada@example.com, works');
    fireEvent.click(button('Finish'));
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/tenant/accounts/codex-ada.json/access', {
        grants: [],
      }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('names the plan alone when the account is not in the list yet', async () => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('/sign-in')
          ? { status: 'ok' }
          : { proxy: { state: 'up' }, services: [], accounts: [], people: [] },
      ),
    );
    setup();
    await signInTo('ChatGPT plan');
    expect(await within(dialog()).findByText('ChatGPT plan works')).toBeTruthy();
  });

  it('disables Give it to with its sentence without the permission to give, and sends no holders', async () => {
    const { onClose } = setup({ canGive: false });
    await signInTo('ChatGPT plan');
    await within(dialog()).findByText('ChatGPT plan, ada@example.com, works');
    expect(dialog()).toHaveTextContent('Only someone who manages people can give an account');
    expect(within(dialog()).getByRole('checkbox', { name: 'bo@example.com' })).toBeDisabled();
    expect(within(dialog()).getByLabelText('Add someone else by email')).toBeDisabled();
    fireEvent.click(button('Finish'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('opens straight on the sign-in of the plan when asked to sign in again', async () => {
    setup({ initialPlan: 'claude' });
    await within(dialog()).findByRole('button', { name: 'Open sign-in page' });
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/accounts/sign-in', { service: 'claude' });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(dialog()).toHaveTextContent('Step 2 of 3');
  });

  it('cancels the sign-in at the proxy when the dialog is left before it ended', async () => {
    const { onClose } = setup();
    fireEvent.click(card('Claude plan'));
    next();
    await within(dialog()).findByRole('button', { name: 'Open sign-in page' });
    fireEvent.click(button('Cancel'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe('/api/tenant/accounts/sign-in?state=st_1');
    expect(onClose).toHaveBeenCalled();
  });

  it("shows the proxy's own words when the sign-in fails and starts a fresh one on retry", async () => {
    setup();
    await signInTo('ChatGPT plan', {
      '/sign-in/complete': { status: 'error', error: 'state mismatch' },
    });
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'The sign-in did not finish: state mismatch',
    );
    answers['/accounts/sign-in'] = { ...START, state: 'st_2' };
    fireEvent.click(button('Retry'));
    await waitFor(() => expect(dialog()).toHaveTextContent('Step 2 of 3'));
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/accounts/sign-in', { service: 'codex' });
  });
});

describe('the models of a plan', () => {
  it('lists what the plan offers with none on, and creates its provider in one change sent at once for the ones ticked', async () => {
    const { onClose, onJob } = setup();
    await signInTo('ChatGPT plan');
    expect(
      await within(dialog()).findByText(/3 models found, none on until you tick them/),
    ).toBeTruthy();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/settings/models/plan', { service: 'codex' });
    const group = within(dialog()).getByRole('group', { name: 'Models of the ChatGPT plan' });
    expect(
      within(group)
        .getAllByRole('checkbox')
        .some((box) => (box as HTMLInputElement).checked),
    ).toBe(false);
    expect(dialog()).toHaveTextContent('No model of this plan is offered until you tick one.');
    fireEvent.click(within(group).getByLabelText(/^GPT-5 Codex/));
    expect(dialog()).not.toHaveTextContent('No model of this plan is offered until you tick one.');
    expect(dialog()).toHaveTextContent('1 model of the ChatGPT plan is turned on.');
    fireEvent.click(button('Finish'));

    await waitFor(() => expect(onJob).toHaveBeenCalledWith('job-9'));
    expect(onClose).toHaveBeenCalled();
    const sent = mockPost.mock.calls.find((call) => call[0] === '/api/tenant/settings/changes');
    expect(sent?.[1]).toEqual({
      ops: [
        {
          op: 'append',
          path: ['models', 'providers'],
          value: {
            id: 'chatgpt-plan',
            kind: 'subscription',
            label: 'ChatGPT plan',
            service: 'codex',
            models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }],
          },
        },
      ],
      credentials: [],
      expectedRevision: 'rev-7',
    });
  });

  it('still connects and gives the account when the plan lists nothing readable, and says why in words', async () => {
    const { onClose } = setup();
    answers['/models/plan'] = { service: 'codex', ok: false, code: 'auth', models: [] };
    await signInTo('ChatGPT plan');
    expect(await within(dialog()).findByText(/The provider refused the key\./)).toBeTruthy();
    fireEvent.click(button('Finish'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockPost).not.toHaveBeenCalledWith('/api/tenant/settings/changes', expect.anything());
  });

  it('asks for no model and makes no provider while other edits wait, or without the permission to change settings', async () => {
    const { unmount } = setup({ blocked: true });
    await signInTo('ChatGPT plan');
    await within(dialog()).findByText('ChatGPT plan, ada@example.com, works');
    expect(dialog()).not.toHaveTextContent('Models of this plan');
    unmount();
    setup({ canWrite: false });
    await signInTo('ChatGPT plan');
    await within(dialog()).findByText('ChatGPT plan, ada@example.com, works');
    expect(dialog()).not.toHaveTextContent('Models of this plan');
    expect(mockPost).not.toHaveBeenCalledWith(
      '/api/tenant/settings/models/plan',
      expect.anything(),
    );
  });

  it('does not ask for the models of a plan that already has its provider', async () => {
    const config = state().config;
    config.models.providers = [
      { id: 'codex', kind: 'subscription', service: 'codex', label: 'ChatGPT plan', models: [] },
    ];
    setup({ state: { ...state(), config } });
    await signInTo('ChatGPT plan');
    await within(dialog()).findByText('ChatGPT plan, ada@example.com, works');
    expect(mockPost).not.toHaveBeenCalledWith(
      '/api/tenant/settings/models/plan',
      expect.anything(),
    );
  });
});

describe('an account that is already here', () => {
  const held = {
    status: 'confirm',
    accountId: ACCOUNT.id,
    account: { label: 'zed@example.com', holders: ['ada@example.com'] },
    canShare: true,
  };

  it('asks the question of the repeated sign-in with buttons that name what they do, and Keep leaves it alone', async () => {
    const { onClose } = setup();
    await signInTo('ChatGPT plan', { '/sign-in/complete': held });
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'This account is already here, given to ada@example.com. Keep it as it is, give it to you instead, or add you to the people who have it?',
    );
    expect(button('Give it to me instead')).toBeEnabled();
    expect(button('Add me to it')).toBeEnabled();
    expect(mockPost).not.toHaveBeenCalledWith(
      '/api/tenant/accounts/sign-in/confirm',
      expect.anything(),
    );

    answers['/sign-in/confirm'] = { status: 'cancelled' };
    fireEvent.click(button('Keep it as it is'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/accounts/sign-in/confirm', {
      state: 'st_1',
      choice: 'keep',
    });
    expect(mockPut).not.toHaveBeenCalled();
    // The account was left as it was: there is nothing to cancel at the proxy.
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('offers no share to someone who cannot share, and goes on to Give it to after the account was moved', async () => {
    setup();
    await signInTo('ChatGPT plan', { '/sign-in/complete': { ...held, canShare: false } });
    await within(dialog()).findByRole('alert');
    expect(dialog()).toHaveTextContent(
      'This account is already here, given to ada@example.com. Keep it as it is, or give it to you instead?',
    );
    expect(within(dialog()).queryByRole('button', { name: 'Add me to it' })).toBeNull();
    fireEvent.click(button('Give it to me instead'));
    expect(await within(dialog()).findByText('ChatGPT plan, ada@example.com, works')).toBeTruthy();
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/accounts/sign-in/confirm', {
      state: 'st_1',
      choice: 'move',
    });
    expect(within(dialog()).getByRole('checkbox', { name: 'bo@example.com' })).toBeEnabled();
  });
});

describe('adding a key', () => {
  const details = (kindName: string) => {
    fireEvent.click(card(kindName));
    next();
    typed('Name', 'Our Box');
    typed('Address', 'https://llm.example.com/v1');
    typed('Key', KEY);
  };

  it('holds the key in a password field and asks for the address, a name and the key before going on', () => {
    setup();
    fireEvent.click(card('Another service'));
    next();
    expect(dialog()).toHaveTextContent('Step 2 of 3');
    const key = screen.getByLabelText('Key') as HTMLInputElement;
    expect(key.type).toBe('password');
    expect(key.autocomplete).toBe('new-password');
    expect(button('Next')).toBeDisabled();
    typed('Address', 'http://insecure.example.com');
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('https');
    typed('Name', 'Our Box');
    typed('Address', 'https://llm.example.com/v1');
    typed('Key', KEY);
    expect(button('Next')).toBeEnabled();
    expect(screen.getByText('It will be called our-box in the settings.')).toBeTruthy();
  });

  it('tests the draft with the typed key for this call only, lists the models with none on, and sends ONE change with the provider, the key once and the role list', async () => {
    const { onClose, onJob } = setup();
    details('Another service');
    // The test needs a model to ask one tiny answer of.
    expect(button('Test and list the models')).toBeDisabled();
    typed('A model to try', 'org/llama-3');
    answers['/models/test'] = {
      ok: true,
      latencyMs: 210,
      modelsListed: true,
      models: [{ id: 'org/llama-3', label: 'Llama 3' }, { id: 'org/other' }],
    };
    fireEvent.click(button('Test and list the models'));
    expect(await within(dialog()).findByRole('status')).toHaveTextContent('It offers 2 models.');
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/settings/models/test', {
      kind: 'openai-compatible',
      baseURL: 'https://llm.example.com/v1',
      model: 'org/llama-3',
      key: KEY,
    });
    next();

    // Nothing is on until ticked, nobody is given anything, and Add is off until a model is on.
    expect(dialog()).toHaveTextContent('Step 3 of 3');
    const offered = within(dialog()).getByRole('group', { name: 'Models the provider offers' });
    expect(within(offered).getByLabelText(/^Llama 3/)).not.toBeChecked();
    expect(button('Add')).toBeDisabled();
    expect(dialog()).toHaveTextContent('Nobody is chosen: nobody can use these models yet.');
    fireEvent.click(within(offered).getByLabelText(/^Llama 3/));
    expect(button('Add')).toBeEnabled();
    const roles = within(dialog()).getByRole('group', { name: 'Give them to' });
    expect(within(roles).queryByRole('checkbox', { name: 'Admins' })).toBeNull();
    fireEvent.click(within(roles).getByRole('checkbox', { name: 'Staff' }));
    expect(dialog()).not.toHaveTextContent('Nobody is chosen');
    expect(dialog()).toHaveTextContent('The models are given to Staff.');
    expect(dialog()).toHaveTextContent('Adds Our Box (Another service).');
    expect(dialog()).toHaveTextContent('1 model: Llama 3.');
    expect(dialog()).toHaveTextContent('never shown');
    expect(dialog()).toHaveTextContent('restarts while this is applied, for about three minutes');

    fireEvent.click(button('Add'));
    await waitFor(() => expect(onJob).toHaveBeenCalledWith('job-9'));
    expect(onClose).toHaveBeenCalled();
    const changes = mockPost.mock.calls.filter(
      (call) => call[0] === '/api/tenant/settings/changes',
    );
    expect(changes).toHaveLength(1);
    const request = changes[0][1];
    expect(request).toEqual({
      ops: [
        { op: 'set', path: ['credentials', 'CONN_OUR_BOX_KEY'], value: 'conn_our_box_key.secret' },
        {
          op: 'append',
          path: ['models', 'providers'],
          value: {
            id: 'our-box',
            kind: 'openai-compatible',
            label: 'Our Box',
            credential: 'CONN_OUR_BOX_KEY',
            baseURL: 'https://llm.example.com/v1',
            models: [{ id: 'org/llama-3', label: 'Llama 3' }],
          },
        },
        {
          op: 'set',
          path: ['roles', 1, 'models'],
          value: ['claude/claude-opus-5', 'our-box/org/llama-3'],
        },
      ],
      credentials: [{ ref: 'CONN_OUR_BOX_KEY', action: 'set', value: KEY }],
      expectedRevision: 'rev-7',
    });
    expect(JSON.stringify(request.ops)).not.toContain(KEY);
  });

  it('never renders the key back: it is gone from every control and from the page the moment it is sent', async () => {
    let finish: (value: unknown) => void = () => undefined;
    setup();
    details('Another service');
    next();
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('Name shown to people'), { target: { value: 'M' } });
    mockPost.mockImplementation((url: string) =>
      url.endsWith('/changes') ? new Promise((resolve) => (finish = resolve)) : reply(url),
    );
    fireEvent.click(button('Add'));
    await waitFor(() =>
      expect(mockPost.mock.calls.some((call) => call[0].endsWith('/changes'))).toBe(true),
    );
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(dialog().textContent).not.toContain(KEY);
    for (const input of Array.from(document.querySelectorAll('input'))) {
      expect((input as HTMLInputElement).value).not.toBe(KEY);
    }
    // After a refusal the key is asked for again: it was cleared, and Add stays off.
    finish(
      Promise.reject({
        response: { data: { message: 'That address is not a public https address' } },
      }),
    );
    expect(
      await within(dialog()).findByText(/That address is not a public https address/),
    ).toBeTruthy();
    expect(screen.getByText(/the key was cleared/)).toBeTruthy();
    expect(button('Add')).toBeDisabled();
    fireEvent.click(button('Back'));
    expect((screen.getByLabelText('Key') as HTMLInputElement).value).toBe('');
  });

  it('says what a failed test was, by its code, and still lets the models be typed', async () => {
    setup();
    details('Another service');
    typed('A model to try', 'first');
    answers['/models/test'] = { ok: false, code: 'unreachable' };
    fireEvent.click(button('Test and list the models'));
    expect(await within(dialog()).findByRole('status')).toHaveTextContent(
      'Nothing answered at that address.',
    );
    next();
    expect(screen.getAllByLabelText('Model id')).toHaveLength(1);
    expect(dialog()).toHaveTextContent('You can still add the provider');
  });

  it('refuses a model id that has a space', () => {
    setup();
    details('Another service');
    next();
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'two words' } });
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('no spaces');
    expect(button('Add')).toBeDisabled();
  });

  it('asks a region and no key for a kind with none, says nothing can be tried, and sends no credential and no role list without the permission to give', async () => {
    const { onJob } = setup({ canGive: false });
    fireEvent.click(card('Amazon Bedrock'));
    next();
    expect(screen.queryByLabelText('Key')).toBeNull();
    expect(dialog()).toHaveTextContent("uses the server's own access");
    expect(dialog()).toHaveTextContent('Nothing can be looked up from here');
    expect(within(dialog()).queryByRole('button', { name: 'Test and list the models' })).toBeNull();
    typed('Region', 'eu west');
    expect(screen.getByText('A region has no spaces.')).toBeTruthy();
    expect(button('Next')).toBeDisabled();
    typed('Region', 'eu-west-1');
    next();
    expect(dialog()).toHaveTextContent('Only someone who manages people can change these lists');
    expect(within(dialog()).getByRole('checkbox', { name: 'Staff' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'eu.model' } });
    fireEvent.change(screen.getByLabelText('Name shown to people'), { target: { value: 'Model' } });
    fireEvent.click(button('Add'));
    await waitFor(() => expect(onJob).toHaveBeenCalledWith('job-9'));
    const sent = mockPost.mock.calls.find((call) => call[0] === '/api/tenant/settings/changes');
    expect(sent?.[1]).toEqual({
      ops: [
        {
          op: 'append',
          path: ['models', 'providers'],
          value: {
            id: 'bedrock',
            kind: 'bedrock',
            label: 'Amazon Bedrock',
            region: 'eu-west-1',
            models: [{ id: 'eu.model', label: 'Model' }],
          },
        },
      ],
      credentials: [],
      expectedRevision: 'rev-7',
    });
  });
});
