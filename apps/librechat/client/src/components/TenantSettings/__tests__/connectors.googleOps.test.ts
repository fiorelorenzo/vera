import {
  buildHostedAddRequest,
  choosePatch,
  clientFileProblem,
  clientProblemOfError,
  defaultLabel,
  emailProblem,
  flowReason,
  googleServerName,
  leftBehind,
  newHostedServer,
  normalEmail,
  portFor,
  profileSignedInTo,
  resolveStep,
  signedInToGoogleAs,
} from '../connectors/googleOps';
import type { ResolveInput } from '../connectors/googleOps';

// Built at run time: a client file's values are secret-shaped, and no literal of one belongs in the repository.
const id = `${'1'.repeat(6)}-${'a'.repeat(10)}`;
const secret = 'x'.repeat(14);
const file = (over: Record<string, unknown>) => JSON.stringify(over);
const installed = { installed: { client_id: id, client_secret: secret, redirect_uris: [] } };

describe('the address and the short name', () => {
  it('takes an ordinary address, tidied, and refuses what cannot be one', () => {
    expect(emailProblem('  Ada.King@Example.org ')).toBeNull();
    expect(normalEmail('  Ada.King@Example.org ')).toBe('ada.king@example.org');
    expect(emailProblem('')).toBe('empty');
    expect(emailProblem('   ')).toBe('empty');
    for (const bad of [
      'ada',
      'ada@',
      '@example.org',
      'ada@example',
      'a b@example.org',
      'ada@@x.org',
    ]) {
      expect(emailProblem(bad)).toBe('bad');
    }
  });

  it('offers the part before the @ as words, capitalised', () => {
    expect(defaultLabel('work@example.org')).toBe('Work');
    expect(defaultLabel('ada.king@example.org')).toBe('Ada king');
    expect(defaultLabel('ada+billing@example.org')).toBe('Ada billing');
    expect(defaultLabel('')).toBe('');
    expect(defaultLabel('@example.org')).toBe('');
  });

  it('makes the server name gws-<slug>, unique among every server, and none from a name that cannot make one', () => {
    expect(googleServerName('Work', [])).toBe('gws-work');
    expect(googleServerName('  Ada   King ', [])).toBe('gws-ada-king');
    expect(googleServerName('Café Lorenzo', [])).toBe('gws-cafe-lorenzo');
    expect(googleServerName('Work', ['gws-work'])).toBe('gws-work-2');
    expect(googleServerName('Work', ['gws-work', 'gws-work-2', 'memory'])).toBe('gws-work-3');
    // A server that is not a Google account does not take the name: only an exact match does.
    expect(googleServerName('Work', ['work', 'linear'])).toBe('gws-work');
    for (const bad of ['', ' ', 'W', '!!', 'a/b']) expect(googleServerName(bad, [])).toBe('');
    expect(googleServerName('x'.repeat(80), [])).toMatch(/^gws-x+$/);
    expect(googleServerName('x'.repeat(80), []).length).toBeLessThanOrEqual(40);
  });

  it('gives the next port when it is one of the installation, and none otherwise', () => {
    const ports = { from: 8771, to: 8779 };
    expect(portFor(8771, ports)).toBe(8771);
    expect(portFor(8779, ports)).toBe(8779);
    expect(portFor(8780, ports)).toBeNull();
    expect(portFor(8770, ports)).toBeNull();
    expect(portFor(undefined, ports)).toBeNull();
    expect(portFor(8771.5, ports)).toBeNull();
  });
});

describe('the client file, checked before it leaves the page', () => {
  it('accepts the file of a Desktop app', () => {
    expect(clientFileProblem(file(installed))).toBeNull();
    expect(clientFileProblem(`\n ${file(installed)} \n`)).toBeNull();
  });

  it('refuses a web client with its own reason, since Google would not accept the redirect', () => {
    expect(
      clientFileProblem(file({ web: { client_id: id, client_secret: secret, redirect_uris: [] } })),
    ).toBe('not_desktop');
  });

  it('refuses what is not JSON, an empty file and a file far bigger than Google makes', () => {
    expect(clientFileProblem('')).toBe('not_json');
    expect(clientFileProblem('client_id=1')).toBe('not_json');
    expect(clientFileProblem(`{"installed": ${'9'.repeat(70_000)}}`)).toBe('not_json');
  });

  it('refuses JSON with no client in it, or a client missing its id or its secret', () => {
    expect(clientFileProblem('[]')).toBe('no_client');
    expect(clientFileProblem('"installed"')).toBe('no_client');
    expect(clientFileProblem('{}')).toBe('no_client');
    expect(clientFileProblem(file({ installed: { client_id: id } }))).toBe('no_client');
    expect(clientFileProblem(file({ installed: { client_secret: secret } }))).toBe('no_client');
    expect(clientFileProblem(file({ installed: { client_id: ' ', client_secret: secret } }))).toBe(
      'no_client',
    );
    expect(clientFileProblem(file({ installed: { client_id: 7, client_secret: secret } }))).toBe(
      'no_client',
    );
  });

  it('never returns any of the text, whatever it holds', () => {
    for (const text of [file(installed), file({ web: installed.installed }), `{"x": "${secret}"`]) {
      expect(String(clientFileProblem(text))).not.toContain(secret);
    }
  });

  it('reads the service\u2019s own four codes and no other answer as a problem with the file', () => {
    const answer = (code: string) => ({ response: { status: 422, data: { ok: false, code } } });
    for (const code of ['not_json', 'not_desktop', 'no_client', 'bad_server']) {
      expect(clientProblemOfError(answer(code))).toBe(code);
    }
    expect(clientProblemOfError(answer('forbidden'))).toBeNull();
    expect(clientProblemOfError(new Error('network'))).toBeNull();
  });
});

describe('the server and the change', () => {
  const input = {
    name: 'gws-work',
    label: ' Work ',
    email: ' Ada@Example.org ',
    port: 8772,
    hosted: 'google-workspace',
    readTools: ['list_calendars', 'get_events'],
  };

  it('makes exactly the server the contract names, address in lower case, no secret in it', () => {
    expect(newHostedServer(input)).toEqual({
      name: 'gws-work',
      title: 'Google Workspace Work',
      transport: { kind: 'streamable-http', url: 'http://127.0.0.1:8772/mcp' },
      auth: { kind: 'none' },
      chatMenu: false,
      timeout: 60000,
      identity: 'ada@example.org',
      fileLinks: ['/attachments/'],
      hosted: {
        kind: 'google-workspace',
        clientFile: 'google-client-gws-work.secret',
        email: 'ada@example.org',
      },
      approval: { ask: [], deny: [] },
      writeTools: [],
      gateUnclassified: true,
      readTools: ['list_calendars', 'get_events'],
    });
  });

  it('appends the server, then its name on every chosen voice, with the revision it was read at and no credential', () => {
    const request = buildHostedAddRequest({ ...input, voices: [0, 2], revision: 'rev-9' });
    expect(request.ops).toEqual([
      { op: 'append', path: ['servers'], value: newHostedServer(input) },
      { op: 'append', path: ['voices', 0, 'servers'], value: 'gws-work' },
      { op: 'append', path: ['voices', 2, 'servers'], value: 'gws-work' },
    ]);
    expect(request.expectedRevision).toBe('rev-9');
    expect(request.credentials).toBeUndefined();
    expect(request.files).toBeUndefined();
  });

  it('refuses a change with no voice or no usable address, which the service would refuse too', () => {
    expect(() => buildHostedAddRequest({ ...input, voices: [], revision: 'r' })).toThrow();
    expect(() =>
      buildHostedAddRequest({ ...input, email: 'ada', voices: [0], revision: 'r' }),
    ).toThrow();
  });
});

describe('a card picked on the first step', () => {
  it('names a card of the list after its id and a Google account on the next step, and drops what an earlier choice left', () => {
    expect(choosePatch({ id: 'linear', auth: { kind: 'oauth' } }, ['memory'])).toEqual({
      catalog: 'linear',
      server: 'linear',
      voice: null,
      email: null,
      label: null,
      flow: null,
      step: 'choose',
    });
    expect(choosePatch({ id: 'linear', auth: { kind: 'oauth' } }, ['linear']).server).toBe(
      'linear-2',
    );
    const google = choosePatch(
      {
        id: 'google-workspace',
        auth: {
          kind: 'hosted',
          hosted: 'google-workspace',
          appUrl: '',
          appHelp: {},
          apis: [],
          ports: { from: 8771, to: 8779 },
        },
      },
      ['gws-work'],
    );
    expect(google.catalog).toBe('google-workspace');
    expect(google.server).toBeNull();
  });
});

describe('which step the address and the installation put the person on', () => {
  const base: ResolveInput = {
    asked: 'choose',
    loading: false,
    busy: false,
    applied: false,
    entry: true,
    canKeys: true,
    clientSaved: true,
    formReady: true,
    whoReady: true,
  };
  const at = (over: Partial<ResolveInput>) => resolveStep({ ...base, ...over });

  it('stands where the address says when everything before it is in place', () => {
    expect(at({ asked: 'google' })).toBe('google');
    expect(at({ asked: 'who' })).toBe('who');
    expect(at({ asked: 'add' })).toBe('add');
  });

  it('opens on Choose until a card of the Google kind is chosen, and when the person may not manage client files', () => {
    expect(at({ asked: 'who', entry: false })).toBe('choose');
    expect(at({ asked: 'who', canKeys: false })).toBe('choose');
    expect(at({ asked: 'choose' })).toBe('choose');
  });

  it('goes back to the Google step while the client file, the address or the short name is missing', () => {
    expect(at({ asked: 'who', clientSaved: false })).toBe('google');
    expect(at({ asked: 'add', formReady: false })).toBe('google');
  });

  it('holds Who uses it until a voice is ticked, and never opens a step after the change before it was sent', () => {
    expect(at({ asked: 'add', whoReady: false })).toBe('who');
    expect(at({ asked: 'signin' })).toBe('add');
    expect(at({ asked: 'check' })).toBe('add');
  });

  it('stays on Add while the change is on its way', () => {
    expect(at({ asked: 'google', busy: true })).toBe('add');
  });

  it('keeps the asked step while the catalog has not answered', () => {
    expect(at({ asked: 'who', loading: true, entry: false })).toBe('who');
  });

  it('resumes after a reload on the step the address names once the account is added', () => {
    expect(at({ applied: true, asked: 'add', clientSaved: false, formReady: false })).toBe('add');
    expect(at({ applied: true, asked: 'signin', clientSaved: false })).toBe('signin');
    expect(at({ applied: true, asked: 'check', clientSaved: false })).toBe('check');
  });

  it('puts an added account that was left before its sign-in on the sign-in, not on the steps already done', () => {
    for (const asked of ['choose', 'google', 'who'] as const) {
      expect(at({ applied: true, asked, clientSaved: false, whoReady: false })).toBe('signin');
    }
  });
});

describe('what leaving takes back', () => {
  it('is the client file saved for an account that was never added, and nothing once it was', () => {
    expect(leftBehind('gws-work', false)).toBe('gws-work');
    expect(leftBehind('gws-work', true)).toBeNull();
    expect(leftBehind(null, false)).toBeNull();
    expect(leftBehind('', false)).toBeNull();
  });
});

describe('the sign-in', () => {
  const profile = (over: Record<string, unknown> = {}) => ({
    name: 'work',
    owner: 'ada@example.org',
    mine: true,
    canManage: true,
    state: 'up',
    accounts: [],
    ...over,
  });
  const google = (label: string, over: Record<string, unknown> = {}) => ({
    label,
    host: 'google.com',
    source: 'detected',
    ...over,
  });

  it('finds a browser signed in to Google as exactly the address, detected or confirmed, whatever the case', () => {
    const as = (account: Record<string, unknown>) =>
      signedInToGoogleAs({ accounts: [account] } as never, 'Ada@Example.org');
    expect(as(google('Google (ada@example.org)'))).toBe(true);
    expect(as(google('Google Workspace (ADA@example.org)'))).toBe(true);
    expect(
      as({
        label: 'accounts.google.com (ada@example.org)',
        host: 'accounts.google.com',
        source: 'confirmed',
      }),
    ).toBe(true);
    // The site names Google even when the label does not.
    expect(as({ label: 'ada@example.org', host: 'mail.google.com', source: 'detected' })).toBe(
      true,
    );
  });

  it('does not take another address, a longer one, another site, an unknown entry or an operator\u2019s list for it', () => {
    const as = (account: Record<string, unknown>) =>
      signedInToGoogleAs({ accounts: [account] } as never, 'ada@example.org');
    expect(as(google('Google (bob@example.org)'))).toBe(false);
    expect(as(google('Google (xada@example.org)'))).toBe(false);
    expect(as(google('Google (ada@example.org.uk)'))).toBe(false);
    expect(as(google('Google'))).toBe(false);
    expect(as({ label: 'GitHub (ada@example.org)', host: 'github.com', source: 'detected' })).toBe(
      false,
    );
    expect(as(google('google.com (ada@example.org)', { unknown: true }))).toBe(false);
    // No source: the entry comes from a list somebody wrote, which is not a proof.
    expect(as({ label: 'Google (ada@example.org)', host: 'google.com' })).toBe(false);
    // An address that says gmail does not make a site Google.
    expect(
      signedInToGoogleAs(
        {
          accounts: [{ label: 'GitHub (ada@gmail.com)', host: 'github.com', source: 'detected' }],
        } as never,
        'ada@gmail.com',
      ),
    ).toBe(false);
    // A word that only contains google is not Google.
    expect(
      as({ label: 'notgoogle.com (ada@example.org)', host: 'notgoogle.com', source: 'confirmed' }),
    ).toBe(false);
    expect(as(google('Not Google (ada@example.org)', { host: null }))).toBe(false);
  });

  it('opens on one of the person\u2019s own browsers that is signed in: not running last, never another person\u2019s, by name when equal', () => {
    const signed = [google('Google (ada@example.org)')];
    const pick = (profiles: unknown[]) =>
      profileSignedInTo(profiles as never, 'ada@example.org')?.name;
    expect(
      pick([profile({ name: 'b', accounts: signed }), profile({ name: 'a', accounts: signed })]),
    ).toBe('a');
    expect(
      pick([
        profile({ name: 'a', state: 'down', accounts: signed }),
        profile({ name: 'b', accounts: signed }),
      ]),
    ).toBe('b');
    expect(
      pick([
        profile({ name: 'a', state: 'signing-in', accounts: signed }),
        profile({ name: 'b', state: 'down', accounts: signed }),
      ]),
    ).toBe('b');
    expect(
      pick([profile({ name: 'a', mine: false, owner: 'bob@example.org', accounts: signed })]),
    ).toBeUndefined();
    expect(pick([profile({ name: 'a', canManage: false, accounts: signed })])).toBeUndefined();
    expect(pick([profile({ name: 'main', mine: false, owner: null, accounts: signed })])).toBe(
      'main',
    );
    expect(pick([profile({ accounts: [] })])).toBeUndefined();
  });

  it('says why a finished sign-in did not finish, by the flow\u2019s code, else by what became of it', () => {
    expect(flowReason({ status: 'signed-in', code: null })).toBeNull();
    expect(flowReason({ status: 'waiting', code: 'bad_address' })).toBeNull();
    expect(flowReason({ status: 'linking', code: null })).toBeNull();
    expect(flowReason({ status: 'failed', code: 'wrong_account' })).toBe('wrong_account');
    expect(flowReason({ status: 'failed', code: null })).toBe('failed');
    expect(flowReason({ status: 'expired', code: null })).toBe('expired');
    expect(flowReason({ status: 'expired', code: 'timeout' })).toBe('timeout');
    expect(flowReason({ status: 'cancelled', code: null })).toBe('cancelled');
  });
});
