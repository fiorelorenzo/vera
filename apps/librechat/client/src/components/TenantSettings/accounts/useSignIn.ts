import { useEffect, useRef, useState } from 'react';
import type { Service } from '../models/kinds';
import { problemText } from '../useTenantSettings';
import { canConnect, redirectProblem } from './ops';
import type { RedirectProblem } from './ops';
import type { SignInChoice, SignInStart, SignInStatus } from './types';
import {
  useCancelSignIn,
  useCompleteSignIn,
  useConfirmSignIn,
  useRefreshAccounts,
  useSignInStatus,
  useStartSignIn,
} from './useAccounts';

/**
 * One sign-in to a plan, from the proxy's start to its answer: the session it opens, the address pasted back, the outcome (polled until
 * it has an answer), the question a repeated sign-in asks and the cancel of a sign-in left unfinished. Both add dialogs (the member's own
 * and the administrators') are built on it, so there is one state machine for it. Nothing typed here is a secret that outlives the call:
 * the pasted address is held only in the component that uses this hook, and cleared once it is sent.
 */
export type SignIn = {
  session: SignInStart | null;
  address: string;
  setAddress: (next: string) => void;
  /** The last answer: waiting, ok, confirm (someone else holds the account), error or cancelled; null before the address is sent. */
  outcome: SignInStatus | null;
  /** The sign-in ended with an account. */
  finished: boolean;
  /** What is wrong with the pasted address, once something is typed. */
  problem: RedirectProblem | null;
  /** The address can be sent now. */
  ready: boolean;
  starting: boolean;
  connecting: boolean;
  deciding: boolean;
  startError: unknown;
  connectError: unknown;
  confirmError: unknown;
  /** Asks the proxy for a sign-in; `onStarted` runs once its page is known. */
  begin: (service: Service, onStarted: () => void) => void;
  /** Sends the pasted address; `onSent` runs once the proxy answered (its answer is the outcome). */
  connect: (onSent: () => void) => void;
  /** Answers "this account is held by someone else". `onKept` runs when the answer was to keep it as it was. */
  decide: (choice: SignInChoice, onKept: () => void) => void;
  /** Drops the sign-in and starts a fresh one. */
  retry: (service: Service, onStarted: () => void) => void;
  /** Cancels the sign-in at the proxy when it did not end; always forgets it here. */
  leave: () => void;
  /** Opens the plan's sign-in page in a new tab. */
  open: () => void;
  clearConnectError: () => void;
};

export function useSignIn(): SignIn {
  const start = useStartSignIn();
  const complete = useCompleteSignIn();
  const cancel = useCancelSignIn();
  const confirm = useConfirmSignIn();
  const refresh = useRefreshAccounts();

  const [session, setSession] = useState<SignInStart | null>(null);
  const [address, setAddress] = useState('');
  const [outcome, setOutcome] = useState<SignInStatus | null>(null);
  // Whether the proxy has no more to do with this sign-in (it ended with an account, or was left as it was): nothing to cancel then.
  const ended = useRef(false);

  const settle = (next: SignInStatus | null) => {
    ended.current = next?.status === 'ok' || next?.status === 'cancelled';
    setOutcome(next);
  };

  const polled = useSignInStatus(session?.state ?? null, outcome?.status === 'wait');
  // The poll's answer is kept the moment it is final, so a later refetch (the tab regaining focus) can never turn "added" into an error.
  useEffect(() => {
    if (polled.data && polled.data.status !== 'wait') settle(polled.data);
  }, [polled.data]);
  useEffect(() => {
    if (polled.isError) settle({ status: 'error', error: problemText(polled.error) || undefined });
  }, [polled.isError, polled.error]);

  const finished = outcome?.status === 'ok';
  useEffect(() => {
    if (finished) refresh();
    // The list is read again once, when the sign-in ends with an account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finished]);

  const leave = () => {
    if (session && !ended.current) cancel.mutate(session.state);
    setSession(null);
  };

  const begin = (service: Service, onStarted: () => void) => {
    start.mutate(service, {
      onSuccess: (result) => {
        setSession(result);
        setAddress('');
        settle(null);
        onStarted();
      },
    });
  };

  const connect = (onSent: () => void) => {
    if (!session) return;
    settle(null);
    complete.mutate(
      { state: session.state, redirectUrl: address.trim() },
      {
        onSuccess: (result) => {
          setAddress('');
          settle(result);
          onSent();
        },
      },
    );
  };

  const decide = (choice: SignInChoice, onKept: () => void) => {
    if (!session) return;
    confirm.mutate(
      { state: session.state, choice },
      {
        onSuccess: (result) => {
          settle(result);
          if (result.status === 'cancelled') onKept();
        },
      },
    );
  };

  const retry = (service: Service, onStarted: () => void) => {
    leave();
    settle(null);
    begin(service, onStarted);
  };

  const open = () => {
    if (session) window.open(session.url, '_blank', 'noopener,noreferrer');
  };

  return {
    session,
    address,
    setAddress,
    outcome,
    finished,
    problem: session && address.trim() !== '' ? redirectProblem(address, session.state) : null,
    ready: session !== null && canConnect(address, session.state),
    starting: start.isLoading,
    connecting: complete.isLoading,
    deciding: confirm.isLoading,
    startError: start.error,
    connectError: complete.error,
    confirmError: confirm.error,
    begin,
    connect,
    decide,
    retry,
    leave,
    open,
    clearConnectError: () => complete.reset(),
  };
}
