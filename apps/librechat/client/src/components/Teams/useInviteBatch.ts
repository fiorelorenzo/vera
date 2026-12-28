/**
 * TENANT-ONLY. Inviting one or several addresses: they are sent one after the other, each waiting for its answer, and each
 * answers for itself. The head limits how fast a person may invite and says how long to wait (`429`, `Retry-After`): a short
 * wait is waited here and said on screen, a long one stops the sending and keeps what was not sent in the field.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  teamsApi,
  teamErrorCode,
  useRefreshTeams,
  teamErrorStatus,
  retryAfterSeconds,
} from '~/data-provider/Teams';
import type { TranslationKeys } from '~/hooks';
import { teamErrorKey } from './model';

/** The longest wait the page goes through by itself. */
export const SHORT_WAIT_S = 60;

export type InviteResult =
  | { email: string; state: 'sent' }
  | { email: string; state: 'refused'; reason: TranslationKeys };

/** Why the sending stopped: when to try again (null: the head did not say) and whether addresses are left in the field. */
export type InviteStop = { until: Date | null; kept: boolean };

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The addresses typed in one field: split on spaces, commas and semicolons, each once. */
export function parseAddresses(text: string): string[] {
  const words = text
    .split(/[\s,;]+/)
    .map((word) => word.replace(/^<|>$/g, '').toLowerCase())
    .filter(Boolean);
  return [...new Set(words)];
}

export interface InviteBatch {
  /** The addresses typed, and after a sending the ones still to send. */
  field: string;
  setField: (value: string) => void;
  /** What each address of the last sending answered, in the order sent. */
  results: InviteResult[];
  busy: boolean;
  /** Seconds the page is waiting before it goes on by itself. */
  waiting: number | null;
  stopped: InviteStop | null;
  /** `fromField`: the addresses come from the field, so what is left to send goes back there. */
  send: (emails: string[], roles: string[], options: { fromField: boolean }) => Promise<void>;
}

export default function useInviteBatch(teamId: string): InviteBatch {
  const refresh = useRefreshTeams();
  const [field, setField] = useState('');
  const [results, setResults] = useState<InviteResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<number | null>(null);
  const [stopped, setStopped] = useState<InviteStop | null>(null);
  const running = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  /* A team that is left takes its sending with it: nothing is sent where nobody can read the answer. */
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      clearTimeout(timer.current);
    };
  }, []);

  const send = useCallback(
    async (emails: string[], roles: string[], { fromField }: { fromField: boolean }) => {
      if (running.current || emails.length === 0) {
        return;
      }
      running.current = true;
      setBusy(true);
      setStopped(null);
      setResults([]);
      /** What goes back in the field: what could not be read as an address, what failed and what was not sent. */
      const kept: string[] = [];
      const answer = (result: InviteResult) => setResults((all) => [...all, result]);

      let next = 0;
      while (next < emails.length && !gone.current) {
        const email = emails[next];
        if (!ADDRESS.test(email)) {
          answer({ email, state: 'refused', reason: 'com_teams_invite_not_address' });
          kept.push(email);
          next += 1;
          continue;
        }
        try {
          await teamsApi.invite(teamId, email, roles);
          answer({ email, state: 'sent' });
          void refresh();
        } catch (error) {
          if (teamErrorStatus(error) === 429 || teamErrorCode(error) === 'rate') {
            const seconds = retryAfterSeconds(error);
            if (seconds != null && seconds <= SHORT_WAIT_S) {
              const wait = Math.max(1, seconds);
              setWaiting(wait);
              await new Promise<void>((resolve) => {
                timer.current = setTimeout(resolve, wait * 1000);
              });
              setWaiting(null);
              continue;
            }
            kept.push(...emails.slice(next));
            setStopped({
              until: seconds == null ? null : new Date(Date.now() + seconds * 1000),
              kept: fromField,
            });
            break;
          }
          const code = teamErrorCode(error);
          answer({ email, state: 'refused', reason: teamErrorKey(error) });
          if (code !== 'already_member') {
            kept.push(email);
          }
          /* The team may have gone, or what one may do in it changed. */
          void refresh();
        }
        next += 1;
      }

      running.current = false;
      if (gone.current) {
        return;
      }
      if (fromField) {
        setField(kept.join(', '));
      }
      setBusy(false);
    },
    [teamId, refresh],
  );

  return { field, setField, results, busy, waiting, stopped, send };
}
