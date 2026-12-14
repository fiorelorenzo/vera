import { StatusBadge } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import type { StatusTone } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import type { ConnectorCheckRecord } from '../types';
import type { KeyStatus } from './ops';

/**
 * What a person's own sign-in to a connection is, said the same way on every row that has one (their own Google account, an OAuth connector, a
 * shared connector they sign in to): colour, icon and words together, and the action that fixes it. `wrong-account` is only known where an account is
 * expected (a Google account is pinned to one address); a shared OAuth connector has none, so its row never says it.
 */
export type SignInState = 'connected' | 'not-connected' | 'expired' | 'wrong-account';

export const SIGN_IN_LOOK: Record<SignInState, { tone: StatusTone; icon: LucideIcon }> = {
  connected: LOOK.done,
  'not-connected': LOOK.unknown,
  expired: LOOK.attention,
  'wrong-account': LOOK.failed,
};

export const SIGN_IN_TEXT: Record<SignInState, TranslationKeys> = {
  connected: 'com_connections_state_connected',
  'not-connected': 'com_connections_state_not_connected',
  expired: 'com_connections_state_expired',
  'wrong-account': 'com_connections_state_wrong_account',
};

/** The button that fixes each state (a connected row has nothing to fix), and its label for a screen reader, which names the connection. */
export const SIGN_IN_FIX: Record<
  Exclude<SignInState, 'connected'>,
  { text: TranslationKeys; label: TranslationKeys }
> = {
  'not-connected': {
    text: 'com_connections_sign_in',
    label: 'com_connections_sign_in_label',
  },
  expired: {
    text: 'com_connections_fix_expired',
    label: 'com_connections_fix_expired_label',
  },
  'wrong-account': {
    text: 'com_connections_fix_wrong_account',
    label: 'com_connections_fix_wrong_account_label',
  },
};

/** The codes of a head check that mean the sign-in is no longer there. */
const GONE = new Set(['needs_sign_in', 'not_connected']);

/**
 * The sign-in state of a connection of the person's own, from the last check the service kept, or `null` when the connection has no sign-in to speak of
 * (a key, a database) or its last check failed for another reason (that is the row's "Failing"). A Google account whose sign-in ended with
 * another address says so; one that was signed in and now asks again is expired; one that was never checked is not connected.
 */
export function ownSignIn(
  status: KeyStatus,
  check: ConnectorCheckRecord | undefined,
): SignInState | null {
  if (status !== 'account' && status !== 'person') return null;
  if (check?.code === 'wrong_account') return 'wrong-account';
  if (check?.ok === true) return 'connected';
  if (check === undefined) return 'not-connected';
  if (status === 'account' && check.code && GONE.has(check.code)) return 'expired';
  if (status === 'person') return 'not-connected';
  return null;
}

/** What the head says of a shared connector for this person (`/api/mcp/connection/status`): signed in, never signed in, or a sign-in that stopped working. */
export type SharedStatus = {
  connectionState?: 'disconnected' | 'connecting' | 'connected' | 'error';
  authorizationState?:
    | 'not_required'
    | 'authorizing'
    | 'authorized'
    | 'needs_authorization'
    | 'error';
};

export function sharedSignIn(status: SharedStatus | undefined): SignInState {
  if (!status) return 'not-connected';
  if (status.connectionState === 'connected' || status.authorizationState === 'authorized') {
    return 'connected';
  }
  if (status.authorizationState === 'error' || status.connectionState === 'error') return 'expired';
  return 'not-connected';
}

export function SignInBadge({
  state,
  testId,
  className,
}: {
  state: SignInState;
  testId?: string;
  className?: string;
}) {
  const localize = useLocalize();
  return (
    <StatusBadge
      data-testid={testId}
      data-state={state}
      className={className}
      {...SIGN_IN_LOOK[state]}
      label={localize(SIGN_IN_TEXT[state])}
    />
  );
}
