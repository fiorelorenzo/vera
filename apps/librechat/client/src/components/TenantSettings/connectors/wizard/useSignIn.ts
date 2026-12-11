import { useCallback, useEffect, useRef, useState } from 'react';
import { dataService } from 'librechat-data-provider';
import { getMCPOAuthPollingOutcome, isTerminalMCPOAuthPollingError } from '~/hooks/MCP/polling';
import { openInNewTab } from '~/utils';

/**
 * Signing in to an OAuth connector from a wizard: the head's own MCP sign-in (`POST /api/mcp/:server/reinitialize` answers the vendor's
 * page, which opens in a new tab; the head's connection state says when it finished). Nothing is pasted back: the person signs in
 * in the other tab and this page notices. The calls are the ones the chat's own connector menu makes.
 */
export const SIGN_IN_POLL_MS = 3000;
/** How long the head holds an attempt open when it does not say (its own default, ten minutes). */
const FALLBACK_WINDOW_MS = 600_000;

export type SignInPhase =
  | 'checking'
  | 'idle'
  | 'starting'
  | 'waiting'
  | 'done'
  | 'cancelled'
  | 'expired'
  | 'failed';

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const connectedNow = (status: {
  connectionStatus?: string;
  authorizationState?: string;
}): boolean =>
  status.authorizationState === 'authorized' ||
  (status.connectionStatus === 'connected' &&
    status.authorizationState !== 'authorizing' &&
    status.authorizationState !== 'needs_authorization');

export function useSignIn(server: string) {
  const [phase, setPhase] = useState<SignInPhase>('checking');
  const [url, setUrl] = useState<string | null>(null);
  /** Bumped to end whatever poll is running (a new attempt, a cancel, leaving the step). */
  const attempt = useRef(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      attempt.current += 1;
    };
  }, []);

  const set = useCallback((next: SignInPhase, gen?: number) => {
    if (alive.current && (gen === undefined || gen === attempt.current)) setPhase(next);
  }, []);

  // A person who comes back to the step (Finish, a reload) may be signed in already: say so instead of asking again.
  useEffect(() => {
    const gen = attempt.current;
    dataService
      .getMCPServerConnectionStatus(server)
      .then((status) => set(connectedNow(status) ? 'done' : 'idle', gen))
      .catch(() => set('idle', gen));
  }, [server, set]);

  const poll = useCallback(
    async (gen: number, flowId: string | undefined, windowMs: number) => {
      const started = Date.now();
      while (gen === attempt.current && alive.current) {
        await pause(SIGN_IN_POLL_MS);
        if (gen !== attempt.current || !alive.current) return;
        if (Date.now() - started > windowMs) {
          set('expired', gen);
          return;
        }
        let completed = false;
        if (flowId) {
          try {
            const flow = await dataService.getMCPOAuthStatus(flowId);
            const outcome = getMCPOAuthPollingOutcome(flow);
            if (outcome === 'failed') {
              set('failed', gen);
              return;
            }
            completed = outcome === 'completed';
          } catch (error) {
            // A flow the head no longer knows is not a reason to stop: the connection state below still answers.
            if (!isTerminalMCPOAuthPollingError(error)) continue;
          }
        }
        try {
          const status = await dataService.getMCPServerConnectionStatus(server);
          if (completed || connectedNow(status)) {
            // The flow ending is credentials stored, not tools discovered: connect once more so the server is usable.
            const ready = await dataService.reinitializeMCPServer(server).catch(() => null);
            set(ready && ready.success && !ready.oauthRequired ? 'done' : 'failed', gen);
            return;
          }
        } catch {
          // The head may be busy; the next poll asks again.
        }
      }
    },
    [server, set],
  );

  const start = useCallback(async () => {
    attempt.current += 1;
    const gen = attempt.current;
    set('starting', gen);
    setUrl(null);
    try {
      const answer = await dataService.reinitializeMCPServer(server);
      if (gen !== attempt.current) return;
      if (!answer.success) {
        set('failed', gen);
        return;
      }
      if (answer.oauthRequired && answer.oauthUrl) {
        setUrl(answer.oauthUrl);
        openInNewTab(answer.oauthUrl);
        set('waiting', gen);
        void poll(gen, answer.flowId, answer.oauthTimeout ?? FALLBACK_WINDOW_MS);
      } else {
        set('done', gen);
      }
    } catch {
      set('failed', gen);
    }
  }, [server, poll, set]);

  const cancel = useCallback(() => {
    attempt.current += 1;
    setUrl(null);
    set('cancelled');
    void dataService.cancelMCPOAuth(server).catch(() => undefined);
  }, [server, set]);

  return { phase, url, start, cancel };
}
