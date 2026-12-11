import type { ConnectorCheckRecord } from '../types';
import type { KeyStatus } from './ops';

/** What the last real check of a connector says about it: colour, icon and words, never one alone. */
export type RowState = 'working' | 'sign_in' | 'key' | 'failing' | 'unchecked';

/**
 * A connector's state from what the service kept (LOR-772): a key that is missing is "Key missing" whatever else; an OAuth connector
 * with no check that passed is "Sign-in missing" (nobody has signed in yet, or the sign-in is gone); otherwise the last check's own
 * answer, or "Not checked" when it was never made. A Google account of the installation (LOR-800) reads "Sign-in missing" until a check
 * has been made (nobody has signed in as far as the page knows), and after one says what that check found, a failure included.
 */
export function rowState(status: KeyStatus, check: ConnectorCheckRecord | undefined): RowState {
  if (status === 'unset') return 'key';
  if (status === 'account' && check === undefined) return 'sign_in';
  if (status === 'person' && check?.ok !== true) return 'sign_in';
  if (check === undefined) return 'unchecked';
  return check.ok ? 'working' : 'failing';
}
