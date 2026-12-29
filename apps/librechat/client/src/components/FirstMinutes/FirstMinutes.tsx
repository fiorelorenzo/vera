/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The four screens a new account walks before its first chat, on a route of their own with no rail. Each choice is saved as it
 * is made, so every screen can be skipped; the screen a person is at is in the address and on their record, so a reload and a
 * second device stay where they were. A screen with nothing to offer this person is not one of theirs, and the count follows.
 */
import useIsPerson from '~/utils/person';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { Button, useToastContext } from '@librechat/client';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { ReactNode } from 'react';
import type { FirstMinutesStep } from '~/data-provider';
import {
  useVeraSave,
  settleVera,
  useVeraQuery,
  FIRST_MINUTES_STEPS,
  useGetStartupConfig,
  saveFirstMinutesStep,
  useFirstMinutesQuery,
} from '~/data-provider';
import { errorStatus } from '~/components/TenantSettings/useTenantSettings';
import useVeraFace from '~/components/MyAgents/useVeraFace';
import { doorOf } from '~/components/Connections/door';
import useAuthRedirect from '~/routes/useAuthRedirect';
import { firstName, useEndFirstMinutes } from './account';
import { NotificationSeverity } from '~/common';
import { Loading } from '~/components/Loading';
import { firstQuestion } from './question';
import { useLocalize } from '~/hooks';
import AnswerStep from './AnswerStep';
import NotifyStep from './NotifyStep';
import ModelStep from './ModelStep';
import ToolsStep from './ToolsStep';
import LookStep from './LookStep';
import useHelp from './useHelp';

/** How long leaving waits for what is still being saved: the person is let in either way. */
const SAVE_WAIT_MS = 4000;

/** The page: the way to leave at the top, one screen in the middle, the steps at the foot. */
function Page({
  onLeave,
  foot,
  children,
}: {
  onLeave: () => void;
  foot?: ReactNode;
  children: ReactNode;
}) {
  const localize = useLocalize();
  return (
    <main className="bg-surface-primary text-text-primary flex h-dvh flex-col">
      <div className="flex justify-end px-2 pt-2">
        <Button type="button" variant="ghost" className="min-h-11" onClick={onLeave}>
          <X aria-hidden="true" className="size-4" />
          {localize('com_welcome_leave')}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col justify-center">
          {children}
        </div>
      </div>
      {foot ? (
        <div className="border-border-light border-t">
          <div className="pb-safe-foot mx-auto flex w-full max-w-3xl items-center gap-2 px-4 pt-3">
            {foot}
          </div>
        </div>
      ) : null}
    </main>
  );
}

export default function FirstMinutes() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { step } = useParams();
  const { search } = useLocation();
  const [params] = useSearchParams();
  const { showToast } = useToastContext();
  const { user, isAuthenticated } = useAuthRedirect();
  const status = useFirstMinutesQuery(isAuthenticated);
  const startup = useGetStartupConfig();
  const vera = useVeraQuery(isAuthenticated);
  /* TENANT-ONLY: somebody only in a team chooses how their Vera looks and answers; no connector is theirs and nothing is pushed. */
  const person = useIsPerson();
  const help = useHelp(isAuthenticated && !person);
  const { faceStyle, starting, look } = useVeraFace(vera.data);
  const { save, flush } = useVeraSave({
    onSaved: () => undefined,
    onFailed: () =>
      showToast({
        message: localize('com_ui_error_updating_preferences'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      }),
  });
  const end = useEndFirstMinutes();

  const saved = status.data?.step ?? null;
  /* The head says they are over, on an account this page still holds as in them: another device or tab ended them. */
  const over = status.data != null && saved == null;
  const modelFirst = status.data?.ready === false && status.data.admin;
  /* The first load alone waits: a read asked again after it failed must not take the open screen, and its fields, away. */
  const reading =
    status.data == null || startup.isInitialLoading || vera.isInitialLoading || help.loading;
  const loaded = useRef(false);
  loaded.current ||= !reading;
  const loading = !loaded.current;
  /* Whether she is theirs could not be told: where they are is left on the record as it was. */
  const veraUnread = vera.data == null && vera.isError && errorStatus(vera.error) !== 404;

  /* A screen with nothing to offer is none of theirs. */
  const screens = FIRST_MINUTES_STEPS.filter((each) => {
    if (each === 'look') return look != null;
    if (each === 'answer') return vera.data != null;
    if (each === 'tools') return !person && (help.rows.length > 0 || params.has('add'));
    return !person;
  });
  /* The address names the screen; without one, the screen on their record, or the next after it that they have. */
  const from = saved == null ? 0 : FIRST_MINUTES_STEPS.indexOf(saved);
  const current: FirstMinutesStep =
    screens.find((each) => each === step) ??
    screens.find((each) => FIRST_MINUTES_STEPS.indexOf(each) >= from) ??
    screens[screens.length - 1] ??
    'notify';
  const index = screens.indexOf(current);
  const shown = !loading && saved != null && !modelFirst;

  /* Cleared on the page's own record too, or the app would send them back here. */
  useEffect(() => {
    if (over) {
      end('/c/new');
    }
  }, [over, end]);

  useEffect(() => {
    if (shown && step !== current) {
      navigate({ pathname: `/welcome/${current}`, search }, { replace: true });
    }
  }, [shown, step, current, search, navigate]);

  const kept = useRef<FirstMinutesStep>();
  useEffect(() => {
    if (!shown || veraUnread || current === (kept.current ?? saved)) {
      return;
    }
    kept.current = current;
    /* One the head does not take is written again with the next screen. */
    saveFirstMinutesStep(current).catch(() => undefined);
  }, [shown, veraUnread, current, saved]);

  /* The new screen's question takes the focus; the first screen drawn leaves it where the page put it. */
  const drawn = useRef<FirstMinutesStep>();
  useEffect(() => {
    if (!shown) {
      return;
    }
    if (drawn.current != null && drawn.current !== current) {
      document.querySelector<HTMLElement>('[data-step-heading]')?.focus();
    }
    drawn.current = current;
  }, [shown, current]);

  /* The chat opens once what was chosen is on the head and her face has been read again. */
  const [closing, setClosing] = useState(false);
  const closed = useRef(false);
  const close = useCallback(
    async (to: string) => {
      if (closed.current) {
        return;
      }
      closed.current = true;
      setClosing(true);
      await Promise.race([
        settleVera(),
        new Promise((resolve) => setTimeout(resolve, SAVE_WAIT_MS)),
      ]);
      end(to);
    },
    [end],
  );
  const leave = useCallback(() => void close('/c/new'), [close]);

  if (status.isError && status.data == null) {
    return (
      <Page onLeave={leave}>
        <div role="alert" className="mx-auto flex flex-col items-center gap-4 text-center">
          <p className="text-sm">{localize('com_welcome_error')}</p>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => void status.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Page>
    );
  }
  if (loading || over) {
    return (
      <Page onLeave={leave}>
        <div className="flex justify-center">
          <Loading label={localize('com_ui_loading')} />
        </div>
      </Page>
    );
  }
  if (modelFirst) {
    return (
      <Page onLeave={leave}>
        <ModelStep />
      </Page>
    );
  }

  const go = (to: FirstMinutesStep) => {
    flush();
    navigate(`/welcome/${to}`);
  };
  const forward = () => {
    const next = screens[index + 1];
    if (next) {
      go(next);
      return;
    }
    const question = localize(firstQuestion(help.rows, new Date().getHours()));
    void close(`/c/new?prompt=${encodeURIComponent(question)}`);
  };

  const body = () => {
    if (current === 'look' && look && starting && vera.data?.look) {
      return (
        <LookStep
          name={firstName(user?.name, user?.email)}
          look={look}
          own={vera.data.look.own}
          starting={starting}
          faceStyle={faceStyle}
          onChange={save}
          onSettle={flush}
        />
      );
    }
    if (current === 'answer' && vera.data) {
      return (
        <AnswerStep
          answer={vera.data.answer}
          look={look}
          faceStyle={faceStyle}
          onChange={save}
          onSettle={flush}
        />
      );
    }
    if (current === 'tools' && help.state) {
      return <ToolsStep rows={help.rows} state={help.state} />;
    }
    return <NotifyStep rounds={startup.data?.initiativeEnabled === true} />;
  };

  /* A connector's wizard has a foot of its own. */
  const connecting =
    current === 'tools' && help.state != null && doorOf(params, help.state) != null;

  return (
    <Page
      onLeave={leave}
      foot={
        connecting ? undefined : (
          <>
            {index > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-11 shrink-0"
                aria-label={localize('com_ui_back')}
                disabled={closing}
                onClick={() => go(screens[index - 1])}
              >
                <ArrowLeft aria-hidden="true" className="size-4" />
              </Button>
            ) : null}
            <p className="text-text-secondary text-sm">
              {localize('com_welcome_progress', { 0: index + 1, 1: screens.length })}
            </p>
            <Button
              type="button"
              variant="ghost"
              className="ml-auto min-h-11"
              disabled={closing}
              onClick={forward}
            >
              {localize('com_ui_skip')}
            </Button>
            <Button
              type="button"
              variant="primary"
              className="min-h-11"
              loading={closing}
              onClick={forward}
            >
              {localize(index === screens.length - 1 ? 'com_welcome_start' : 'com_welcome_next')}
            </Button>
          </>
        )
      }
    >
      {status.data?.ready === false ? (
        <p role="status" className="text-text-secondary mb-4 text-center text-sm">
          {localize('com_welcome_model_member')}
        </p>
      ) : null}
      {body()}
    </Page>
  );
}
