/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The `Per iniziare` card (LOR-1058, `docs/design/DECISIONS.md` first-run row of 2026-12-01): a person with no conversations yet
 * sees three steps on the new chat, each with its named button and a done state: turn on notifications (with the reason),
 * connect accounts (Connections), try a prompt. The card goes away when the three are done or when the person hides it, and the
 * hiding is remembered per person on this device. A step a person did on another device shows done here as soon as the page can
 * tell (connected accounts come from the server; the notification permission from the browser).
 */
import { useCallback, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { useNavigate } from 'react-router-dom';
import { Check, CircleCheck } from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import { useConversationsInfiniteQuery } from '~/data-provider';
import { useConnections } from '~/components/Connections/useConnections';
import { subscribeToPush } from '~/hooks/useTenantInbox';
import { useAuthContext, useLocalize } from '~/hooks';
import { useChatFormContext } from '~/Providers';
import { mainTextareaId } from '~/common';
import temporaryStore from '~/store/temporary';

const keyFor = (kind: 'hidden' | 'tried', userId: string) => `get-started:${kind}:${userId}`;

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string) {
  try {
    localStorage.setItem(key, '1');
  } catch {
    /* A browser that refuses storage shows the card again next time, which is harmless. */
  }
}

function notificationPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

function Step({
  index,
  done,
  title,
  note,
  children,
}: {
  index: number;
  done: boolean;
  title: string;
  note?: string;
  children?: React.ReactNode;
}) {
  const localize = useLocalize();
  return (
    <li className="flex items-start gap-3 py-2.5" data-done={done}>
      <span
        aria-hidden="true"
        className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border text-xs font-medium ${
          done
            ? 'border-status-success text-status-success'
            : 'border-border-xheavy text-text-primary'
        }`}
      >
        {done ? <Check className="size-3" /> : index}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <span className="text-text-primary text-sm font-medium">{title}</span>
          {done && (
            <StatusBadge
              tone="success"
              icon={CircleCheck}
              label={localize('com_ui_get_started_done')}
            />
          )}
        </div>
        {!done && note != null && <p className="text-text-secondary text-sm">{note}</p>}
        {!done && children != null && <div className="flex flex-wrap gap-2">{children}</div>}
      </div>
    </li>
  );
}

export default function GetStarted() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { user, token, isAuthenticated } = useAuthContext();
  const { setValue } = useChatFormContext();
  const isTemporary = useRecoilValue(temporaryStore.isTemporary);
  const userId = user?.id ?? '';

  const [hidden, setHidden] = useState(() => readFlag(keyFor('hidden', userId)));
  const [tried, setTried] = useState(() => readFlag(keyFor('tried', userId)));
  const [permission, setPermission] = useState(notificationPermission);

  const conversations = useConversationsInfiniteQuery(
    {},
    { enabled: isAuthenticated && userId !== '' && !hidden, staleTime: 30_000 },
  );
  const connections = useConnections(isAuthenticated && userId !== '' && !hidden);

  const pages = conversations.data?.pages;
  const noConversations =
    pages != null && pages.every((page) => (page.conversations ?? []).length === 0);
  const notificationsDone = permission === 'granted';
  const accountsDone = (connections.data?.mine?.length ?? 0) > 0;

  const turnOnNotifications = useCallback(async () => {
    if (typeof Notification === 'undefined') {
      return;
    }
    const answer = await Notification.requestPermission();
    setPermission(answer);
    if (answer === 'granted' && token != null) {
      void subscribeToPush(token);
    }
  }, [token]);

  const tryPrompt = useCallback(
    (text: string) => {
      setValue('text', text, { shouldDirty: true, shouldTouch: true });
      const textarea = document.getElementById(mainTextareaId) as HTMLTextAreaElement | null;
      textarea?.focus();
      textarea?.setSelectionRange(text.length, text.length);
      writeFlag(keyFor('tried', userId));
      setTried(true);
    },
    [setValue, userId],
  );

  const hide = useCallback(() => {
    writeFlag(keyFor('hidden', userId));
    setHidden(true);
  }, [userId]);

  const doneCount = [notificationsDone, accountsDone, tried].filter(Boolean).length;
  if (hidden || isTemporary || !noConversations || doneCount === 3) {
    return null;
  }

  const prompts = [
    localize('com_ui_get_started_prompt_agenda'),
    localize('com_ui_get_started_prompt_mail'),
  ];
  return (
    <section
      aria-labelledby="get-started-title"
      className="border-border-light bg-surface-primary mt-6 w-full max-w-md rounded-lg border p-4 text-left"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h2 id="get-started-title" className="text-text-primary text-sm font-semibold">
            {localize('com_ui_get_started')}
          </h2>
          <span className="text-text-secondary text-xs">
            {localize('com_ui_get_started_progress', { 0: String(doneCount) })}
          </span>
        </div>
        <Button variant="ghost" size="sm" className="text-text-primary" onClick={hide}>
          {localize('com_ui_get_started_hide')}
        </Button>
      </div>
      <ol className="divide-border-light mt-1 divide-y">
        <Step
          index={1}
          done={notificationsDone}
          title={localize(
            notificationsDone
              ? 'com_ui_get_started_notifications_on'
              : 'com_ui_get_started_notifications',
          )}
          note={
            permission === 'denied'
              ? localize('com_ui_get_started_notifications_blocked')
              : localize('com_ui_get_started_notifications_reason')
          }
        >
          {permission === 'default' && (
            <Button variant="primary" size="sm" onClick={() => void turnOnNotifications()}>
              {localize('com_ui_get_started_notifications_action')}
            </Button>
          )}
        </Step>
        <Step
          index={2}
          done={accountsDone}
          title={localize(
            accountsDone ? 'com_ui_get_started_accounts_done' : 'com_ui_get_started_accounts',
          )}
          note={localize('com_ui_get_started_accounts_note')}
        >
          <Button
            variant="primary"
            size="sm"
            onClick={() => navigate('/settings?area=my-connections')}
          >
            {localize('com_ui_get_started_accounts_action')}
          </Button>
        </Step>
        <Step
          index={3}
          done={tried}
          title={localize('com_ui_get_started_try')}
          note={localize('com_ui_get_started_try_note')}
        >
          {prompts.map((text) => (
            <Button key={text} variant="secondary" size="sm" onClick={() => tryPrompt(text)}>
              {text}
            </Button>
          ))}
        </Step>
      </ol>
    </section>
  );
}
