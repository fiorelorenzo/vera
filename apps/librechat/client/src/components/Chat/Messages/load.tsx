import { lazy, useState } from 'react';
import { loadScreenMessages } from '@librechat/chat/components';
import type { ChatScreenMessagesProps, ChatScreenMessagesSlots } from '@librechat/chat/components';
import type { ComponentType, ReactElement } from 'react';
import { importWithRecovery } from '~/lib/assets/lazy';

/** TENANT-ONLY `slots`: the trial beside an agent's sheet takes the rail away. */
type ListProps = ChatScreenMessagesProps & { slots?: ChatScreenMessagesSlots };

type MessagesModule = { default: ComponentType<ListProps> };

let pending: Promise<MessagesModule> | null = null;
let loaded: MessagesModule['default'] | null = null;

/**
 * Loads the package message list together with the app's hosts, once. A routed
 * conversation and the composer start it early so the list is not fetched only after the
 * conversation's messages arrive; a failed load is dropped so the next attempt retries.
 * The list renders its own pending turn, pending steers and thread mode from those hosts.
 */
export function preloadMessages(): Promise<MessagesModule> {
  pending ??= importWithRecovery(() =>
    Promise.all([loadScreenMessages(), import('./hosts')]).then(([list]) => list),
  )
    .then((list) => {
      loaded = list.default;
      return list;
    })
    .catch((error: unknown) => {
      pending = null;
      throw error;
    });
  return pending;
}

/** `preloadMessages` already recovers from a stale chunk, so this is a plain `lazy`. */
const Messages = lazy(preloadMessages);

/**
 * Code that is already here is drawn at once: `lazy` suspends on its first render even then, and React holds its fallback
 * for a moment. Chosen once per mount, so the list is not remounted when the code arrives.
 */
function List(props: ListProps) {
  const [Drawn] = useState<ComponentType<ListProps>>(() => loaded ?? Messages);
  return <Drawn {...props} />;
}

/** The chat screen's message list, drawn once its code has loaded. */
export function renderMessages(props: ListProps): ReactElement {
  return <List {...props} />;
}
