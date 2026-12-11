import {
  clearsOnSend,
  clock,
  flowPollInterval,
  hasFailed,
  listPollInterval,
  rowView,
  softError,
  startBody,
  stepsOf,
  telegramStep,
  waitLeft,
  whatsappStep,
} from '../linked/ops';
import type { Account, Flow, TelegramApp } from '../linked/ops';

const account = (over: Partial<Account> = {}): Account => ({
  kind: 'whatsapp',
  server: 'whatsapp-ann',
  owner: 'ann@example.com',
  mine: true,
  state: 'not-linked',
  as: null,
  blocked: null,
  canLink: true,
  canRemove: true,
  tools: [],
  flow: null,
  ...over,
});

const app = (over: Partial<TelegramApp> = {}): TelegramApp => ({
  needsKey: false,
  keyPending: false,
  canSaveKey: true,
  ...over,
});

const flow = (over: Partial<Flow> = {}): Flow => ({
  id: '0123456789abcdef01234567',
  kind: 'telegram',
  method: null,
  status: 'number',
  awaiting: 'phone',
  qr: null,
  pairingCode: null,
  codeVia: null,
  as: null,
  chats: null,
  errorCode: null,
  waitSeconds: null,
  expiresAt: '2026-10-30T10:10:00.000Z',
  ...over,
});

describe('the row of a linked account', () => {
  it('offers Link for an account not linked and Link again for one that is linked or ran out', () => {
    expect(rowView(account({ state: 'not-linked' }), app()).button).toBe('link');
    expect(rowView(account({ state: 'linked', as: '+393331234567' }), app()).button).toBe(
      'link-again',
    );
    expect(rowView(account({ state: 'expired' }), app()).button).toBe('link-again');
  });

  it('keeps the button on for an account that may be linked, and says why it is off for each reason it is off', () => {
    expect(rowView(account(), app()).enabled).toBe(true);
    expect(rowView(account({ canLink: false }), app())).toMatchObject({
      enabled: false,
      note: null,
    });
    expect(rowView(account({ blocked: 'no-admin-key' }), app())).toMatchObject({
      enabled: false,
      note: 'blocked',
    });
    expect(
      rowView(account({ kind: 'telegram', state: 'not-running' }), app({ keyPending: true })),
    ).toMatchObject({ enabled: false, note: 'starting' });
    expect(rowView(account({ state: 'not-running' }), app())).toMatchObject({
      enabled: false,
      note: 'not-running',
    });
  });

  it('lets a Telegram without its application start the wizard even though its service is not running', () => {
    expect(
      rowView(account({ kind: 'telegram', state: 'not-running' }), app({ needsKey: true })).enabled,
    ).toBe(true);
  });

  it('shows the state as read, whatever the person may do', () => {
    expect(rowView(account({ canLink: false, state: 'linked' }), app()).state).toBe('linked');
  });

  it('reads the list again every five seconds only while Telegram starts with an application just saved', () => {
    const answer = (accounts: Account[], telegram: TelegramApp) => ({
      accounts,
      may: { add: { whatsapp: true, telegram: true } },
      telegram,
    });
    const stopped = [account({ kind: 'telegram', state: 'not-running' })];
    expect(listPollInterval(answer(stopped, app({ keyPending: true })))).toBe(5000);
    expect(listPollInterval(answer(stopped, app()))).toBe(false);
    expect(
      listPollInterval(
        answer([account({ kind: 'telegram', state: 'linked' })], app({ keyPending: true })),
      ),
    ).toBe(false);
    expect(listPollInterval(undefined)).toBe(false);
  });
});

describe('the start request', () => {
  it('replaces a link that exists or ran out, and never an account not linked', () => {
    expect(startBody({ kind: 'telegram', state: 'not-linked' }, null)).toEqual({
      kind: 'telegram',
    });
    expect(startBody({ kind: 'telegram', state: 'linked' }, null)).toEqual({
      kind: 'telegram',
      replace: true,
    });
    expect(startBody({ kind: 'whatsapp', state: 'expired' }, 'qr')).toEqual({
      kind: 'whatsapp',
      method: 'qr',
      replace: true,
    });
  });

  it('sends the number only with the code method', () => {
    expect(startBody({ kind: 'whatsapp', state: 'not-linked' }, 'code', '+393331234567')).toEqual({
      kind: 'whatsapp',
      method: 'code',
      phone: '+393331234567',
    });
    expect(startBody({ kind: 'whatsapp', state: 'not-linked' }, 'qr', '+393331234567')).toEqual({
      kind: 'whatsapp',
      method: 'qr',
    });
  });
});

describe('the steps of a pairing', () => {
  it('WhatsApp has three, Telegram has the Key step only when the installation holds no key and Password only when asked', () => {
    expect(stepsOf('whatsapp', false, false)).toEqual(['before', 'link', 'check']);
    expect(stepsOf('telegram', false, false)).toEqual(['number', 'code', 'check']);
    expect(stepsOf('telegram', true, false)).toEqual(['key', 'number', 'code', 'check']);
    expect(stepsOf('telegram', true, true)).toEqual(['key', 'number', 'code', 'password', 'check']);
  });

  it('Telegram: the step follows the status of the flow', () => {
    const at = (status: Flow['status'], keyStep = false) =>
      telegramStep(flow({ status }), keyStep, 'number');
    expect(telegramStep(null, true, 'key')).toBe('key');
    expect(telegramStep(null, false, 'number')).toBe('number');
    expect(at('starting')).toBe('number');
    expect(at('number')).toBe('number');
    expect(at('code')).toBe('code');
    expect(at('password')).toBe('password');
    expect(at('checking')).toBe('check');
    expect(at('linked')).toBe('check');
    // The key step holds until the key is taken up, whatever an old flow says.
    expect(at('number', true)).toBe('key');
  });

  it('a flow that ended badly stays on the step the person was at', () => {
    for (const status of ['failed', 'cancelled', 'expired'] as const) {
      expect(telegramStep(flow({ status }), false, 'code')).toBe('code');
      expect(whatsappStep(flow({ status, kind: 'whatsapp' }), true, 'link')).toBe('link');
    }
  });

  it('WhatsApp: the opening page until Next, then the link, then the check', () => {
    expect(whatsappStep(null, false, 'before')).toBe('before');
    expect(whatsappStep(null, true, 'before')).toBe('link');
    for (const status of ['starting', 'qr', 'code'] as const) {
      expect(whatsappStep(flow({ status, kind: 'whatsapp' }), true, 'link')).toBe('link');
    }
    expect(whatsappStep(flow({ status: 'checking', kind: 'whatsapp' }), true, 'link')).toBe(
      'check',
    );
    expect(whatsappStep(flow({ status: 'linked', kind: 'whatsapp' }), true, 'link')).toBe('check');
  });
});

describe('answers that keep the flow open', () => {
  it('a refused code, number or password is soft while the flow goes on, and a failed flow never is', () => {
    expect(softError(flow({ status: 'code', errorCode: 'bad_code' }))).toBe('bad_code');
    expect(softError(flow({ status: 'number', errorCode: 'bad_phone' }))).toBe('bad_phone');
    expect(softError(flow({ status: 'password', errorCode: 'bad_password' }))).toBe('bad_password');
    expect(softError(flow({ status: 'failed', errorCode: 'bad_code' }))).toBeNull();
    expect(softError(flow({ status: 'code', errorCode: 'wait' }))).toBeNull();
    expect(softError(flow({ status: 'code' }))).toBeNull();
  });

  it('a code and a password are emptied as they are sent, the number stays to be corrected', () => {
    expect(clearsOnSend('code')).toBe(true);
    expect(clearsOnSend('password')).toBe(true);
    expect(clearsOnSend('phone')).toBe(false);
  });

  it('a flow that ended on anything but a link has failed, and a flow that goes on has not', () => {
    expect(hasFailed(flow({ status: 'failed', errorCode: 'timeout' }))).toBe(true);
    expect(hasFailed(flow({ status: 'expired' }))).toBe(true);
    expect(hasFailed(flow({ status: 'cancelled' }))).toBe(true);
    expect(hasFailed(flow({ status: 'linked' }))).toBe(false);
    expect(hasFailed(flow({ status: 'code' }))).toBe(false);
    expect(hasFailed(null)).toBe(false);
  });

  it('is read every two seconds while it goes on and no more once it ends', () => {
    expect(flowPollInterval(flow({ status: 'qr' }))).toBe(2000);
    expect(flowPollInterval(undefined)).toBe(2000);
    expect(flowPollInterval(flow({ status: 'linked' }))).toBe(false);
    expect(flowPollInterval(flow({ status: 'failed' }))).toBe(false);
  });
});

describe('the wait Telegram asks for', () => {
  const waiting = flow({ status: 'failed', errorCode: 'wait', waitSeconds: 240 });
  it('counts down from when the answer arrived and stops at zero', () => {
    expect(waitLeft(waiting, 1_000, 1_000)).toBe(240);
    expect(waitLeft(waiting, 1_000, 61_000)).toBe(180);
    expect(waitLeft(waiting, 1_000, 241_000)).toBe(0);
    expect(waitLeft(waiting, 1_000, 999_000)).toBe(0);
  });
  it('is nothing for a flow that asks for none', () => {
    expect(waitLeft(flow({ status: 'failed', errorCode: 'timeout' }), 0, 0)).toBe(0);
    expect(waitLeft(null, 0, 0)).toBe(0);
  });
  it('is drawn as minutes and seconds', () => {
    expect(clock(240)).toBe('4:00');
    expect(clock(65)).toBe('1:05');
    expect(clock(0)).toBe('0:00');
    expect(clock(-3)).toBe('0:00');
  });
});
