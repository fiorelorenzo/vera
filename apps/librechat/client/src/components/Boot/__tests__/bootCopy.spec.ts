import { QueryClient } from '@tanstack/react-query';
import { PermissionBits, QueryKeys } from 'librechat-data-provider';
import {
  BOOT_COPY_KEY,
  clearBootCopy,
  hasBootCopy,
  keepBootCopy,
  restoreBootCopy,
} from '../bootCopy';

const config = [QueryKeys.startupConfig, true, 'default'];
const voices = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];
const prompts = ['tenant', 'quick-prompts'];

/** A client with the reads of a first screen, and two that must never leave the tab. */
function readScreen(user: string) {
  const client = new QueryClient();
  const stop = keepBootCopy(client, user);
  client.setQueryData(config, { appTitle: 'Homebase' });
  client.setQueryData(voices, { pages: [{ data: [{ id: 'agent_homebase' }] }], pageParams: [] });
  client.setQueryData(prompts, {
    origin: 'person',
    prompts: [{ text: 'Carry on', source: 'followup', origin: 'Quarterly figures' }],
  });
  client.setQueryData([QueryKeys.allConversations], { title: 'Quarterly figures' });
  client.setQueryData([QueryKeys.messages, 'c1'], [{ text: 'the numbers' }]);
  stop();
  client.clear();
  return client;
}

describe('boot copy', () => {
  beforeEach(() => {
    localStorage.clear();
    clearBootCopy();
  });

  it('gives the same person their first screen back, marked to be read again', () => {
    const client = readScreen('user-a');

    restoreBootCopy(client, 'user-a');

    expect(hasBootCopy()).toBe(true);
    expect(client.getQueryData(config)).toEqual({ appTitle: 'Homebase' });
    expect(client.getQueryData(voices)).toBeDefined();
    expect(client.getQueryState(config)?.dataUpdatedAt).toBe(0);
  });

  it('keeps no chat title and no message', () => {
    readScreen('user-a');

    const stored = localStorage.getItem(BOOT_COPY_KEY) ?? '';

    expect(stored).toContain('Carry on');
    expect(stored).not.toContain('Quarterly figures');
    expect(stored).not.toContain('the numbers');
  });

  it('shows a second person nothing of the first, and drops it', () => {
    const client = readScreen('user-a');

    restoreBootCopy(client, 'user-b');

    expect(hasBootCopy()).toBe(false);
    expect(client.getQueryData(config)).toBeUndefined();
    expect(localStorage.getItem(BOOT_COPY_KEY)).toBeNull();
  });

  it('reads nothing an earlier build kept', () => {
    const client = readScreen('user-a');
    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', '/assets/index.newbuild.js');
    document.head.appendChild(script);

    restoreBootCopy(client, 'user-a');
    script.remove();

    expect(client.getQueryData(config)).toBeUndefined();
  });

  it('is gone after sign out, and an answer still on its way does not write it back', () => {
    const client = new QueryClient();
    const stop = keepBootCopy(client, 'user-a');
    client.setQueryData(config, { appTitle: 'Homebase' });

    clearBootCopy();
    client.setQueryData(voices, { pages: [], pageParams: [] });
    stop();

    expect(localStorage.getItem(BOOT_COPY_KEY)).toBeNull();
  });
});
