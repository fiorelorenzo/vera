import { QueryClient } from '@tanstack/react-query';
import { PermissionBits, QueryKeys } from 'librechat-data-provider';
import {
  BOOT_COPY_KEY,
  COPIED_AT,
  clearBootCopy,
  hasBootCopy,
  keepBootCopy,
  ownerOf,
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
    origin: 'tenant',
    prompts: [{ text: 'Plan my week', source: null }],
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
    expect(client.getQueryState(config)?.dataUpdatedAt).toBe(COPIED_AT);
  });

  it('gives back reads that stay answered while they are read again', async () => {
    const client = readScreen('user-a');
    restoreBootCopy(client, 'user-a');

    const reading = client.fetchQuery(prompts, () => new Promise(() => {}), { staleTime: 0 });

    expect(client.getQueryState(prompts)?.status).toBe('success');
    void reading.catch(() => undefined);
    await client.cancelQueries(prompts);
  });

  it('knows the person from the refresh answer, which names them by `_id` alone', () => {
    const client = readScreen('user-a');

    restoreBootCopy(client, ownerOf({ _id: 'user-a' }) as string);

    expect(hasBootCopy()).toBe(true);
  });

  it('keeps no chat title and no message', () => {
    readScreen('user-a');

    const stored = localStorage.getItem(BOOT_COPY_KEY) ?? '';

    expect(stored).toContain('Plan my week');
    expect(stored).not.toContain('Quarterly figures');
    expect(stored).not.toContain('the numbers');
  });

  it('keeps of prompts written from the person’s chats only how many there are', () => {
    const client = new QueryClient();
    const stop = keepBootCopy(client, 'user-a');

    client.setQueryData(prompts, {
      origin: 'person',
      prompts: [
        { text: 'Plan my week', source: null },
        { text: 'Carry on', source: 'followup', origin: 'Quarterly figures', conversationId: 'c1' },
      ],
    });
    stop();

    const stored = localStorage.getItem(BOOT_COPY_KEY) ?? '';
    expect(stored).not.toContain('Plan my week');
    expect(stored).not.toContain('Quarterly figures');
    expect(stored).not.toContain('c1');

    const next = new QueryClient();
    restoreBootCopy(next, 'user-a');
    expect(next.getQueryData(prompts)).toMatchObject({
      prompts: [
        { text: '', source: null },
        { text: '', source: null },
      ],
    });
  });

  it('keeps of a saved voice the basic view alone', () => {
    const client = new QueryClient();
    const stop = keepBootCopy(client, 'user-a');

    /* What the editor's save writes under the key the chat reads. */
    client.setQueryData([QueryKeys.agent, 'agent_b'], {
      id: 'agent_b',
      model: 'kept-model',
      instructions: 'secret words',
      model_parameters: { effort: 'high', additionalModelRequestFields: 'secret fields' },
      tools: ['secret_tool'],
    });
    stop();

    const stored = localStorage.getItem(BOOT_COPY_KEY) ?? '';
    expect(stored).toContain('kept-model');
    expect(stored).toContain('high');
    expect(stored).not.toContain('secret');
  });

  it('keeps the chat’s voice by id and never its expanded form', () => {
    const client = new QueryClient();
    const stop = keepBootCopy(client, 'user-a');

    client.setQueryData([QueryKeys.agent, 'agent_a'], { id: 'agent_a', model: 'm' });
    client.setQueryData([QueryKeys.agent, 'agent_a', 'expanded'], { instructions: 'secret' });
    stop();

    const stored = localStorage.getItem(BOOT_COPY_KEY) ?? '';
    expect(stored).toContain('agent_a');
    expect(stored).not.toContain('secret');
  });

  it('stays gone once another tab has signed out, whatever this one still reads', () => {
    const client = new QueryClient();
    const stop = keepBootCopy(client, 'user-a');
    client.setQueryData(config, { appTitle: 'Homebase' });

    localStorage.removeItem(BOOT_COPY_KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: BOOT_COPY_KEY, newValue: null }));
    client.setQueryData(voices, { pages: [], pageParams: [] });
    stop();

    expect(localStorage.getItem(BOOT_COPY_KEY)).toBeNull();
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
