/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * Under the first chat, only what is still missing: an account, notifications. Whoever stopped halfway through the first
 * minutes finds it here, and so does a person from before them with no chats yet. It goes away once nothing is missing or when
 * the person hides it, which is remembered per person on this device.
 */
import { useId, useState } from 'react';
import { BookOpen } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { Button } from '@librechat/client';
import { useNavigate } from 'react-router-dom';
import type { TranslationKeys } from '~/hooks';
import { useConversationsInfiniteQuery } from '~/data-provider';
import useHelp from '~/components/FirstMinutes/useHelp';
import { GUIDE_PLACES } from '~/components/Guide/places';
import { useOpenGuide } from '~/components/Guide/state';
import { useAuthContext, useLocalize } from '~/hooks';
import useDeviceReach from '~/hooks/useDeviceReach';
import type { ReachState } from '~/hooks/useDeviceReach';
import temporaryStore from '~/store/temporary';

const keyFor = (userId: string) => `get-started:hidden:${userId}`;

function readHidden(userId: string): boolean {
  try {
    return localStorage.getItem(keyFor(userId)) === '1';
  } catch {
    return false;
  }
}

/** What the card says of notifications in each state where they are missing; a state with no line is not missing. */
const NOTIFICATIONS: Partial<Record<ReachState, TranslationKeys>> = {
  default: 'com_missing_notifications_off',
  asking: 'com_missing_notifications_off',
  denied: 'com_missing_notifications_blocked',
  'needs-install': 'com_missing_notifications_iphone',
};

function Item({
  title,
  note,
  children,
}: {
  title: string;
  note: string;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex min-h-14 items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="text-text-primary text-sm font-medium">{title}</p>
        <p className="text-text-secondary text-xs">{note}</p>
      </div>
      {children}
    </li>
  );
}

export default function StillMissing() {
  const localize = useLocalize();
  const headingId = useId();
  const navigate = useNavigate();
  const { user, token, isAuthenticated } = useAuthContext();
  const isTemporary = useRecoilValue(temporaryStore.isTemporary);
  const userId = user?.id ?? '';
  const [hidden, setHidden] = useState(() => readHidden(userId));
  const reach = useDeviceReach(token);
  const openGuide = useOpenGuide();

  const conversations = useConversationsInfiniteQuery(
    {},
    { enabled: isAuthenticated && userId !== '' && !hidden, staleTime: 30_000 },
  );
  const pages = conversations.data?.pages;
  const wanted =
    !hidden &&
    !isTemporary &&
    pages != null &&
    pages.every((page) => (page.conversations ?? []).length === 0);
  const help = useHelp(wanted);

  const account =
    !help.loading &&
    !help.rows.some((row) => row.connected) &&
    help.rows.some((row) => row.products.some((product) => product.action));
  const notifications = NOTIFICATIONS[reach.state];
  if (!wanted || help.loading || (!account && !notifications)) {
    return null;
  }

  const hide = () => {
    try {
      localStorage.setItem(keyFor(userId), '1');
    } catch {
      /* A browser that refuses storage shows the card again next time, which is harmless. */
    }
    setHidden(true);
  };

  return (
    <section
      aria-labelledby={headingId}
      data-testid="still-missing"
      className="border-border-light bg-surface-primary mt-6 w-full max-w-md rounded-lg border px-4 pt-2 pb-1 text-left"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id={headingId} className="text-text-primary text-sm font-semibold">
          {localize('com_missing_title')}
        </h2>
        <Button type="button" variant="ghost" className="min-h-11" onClick={hide}>
          {localize('com_ui_hide')}
        </Button>
      </div>
      <ul className="divide-border-light divide-y">
        {account ? (
          <Item title={localize('com_missing_account')} note={localize('com_missing_account_text')}>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 shrink-0"
              onClick={() => navigate('/settings?area=my-connections')}
            >
              {localize('com_welcome_tools_connect')}
            </Button>
          </Item>
        ) : null}
        {notifications ? (
          <Item title={localize('com_missing_notifications')} note={localize(notifications)}>
            {reach.state === 'default' || reach.state === 'asking' ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 shrink-0"
                loading={reach.state === 'asking'}
                onClick={() => void reach.ask()}
              >
                {localize('com_missing_turn_on')}
              </Button>
            ) : null}
          </Item>
        ) : null}
      </ul>
      <button
        type="button"
        aria-haspopup="dialog"
        className="border-border-light text-link focus-visible:ring-text-primary flex min-h-11 w-full items-center gap-2 border-t text-start text-sm font-medium focus-visible:ring-2 focus-visible:outline-none"
        onClick={(event) => openGuide(GUIDE_PLACES['first-chat'], event.currentTarget)}
      >
        <BookOpen className="size-4 shrink-0" aria-hidden="true" />
        {localize('com_guide_first_chat')}
      </button>
    </section>
  );
}
