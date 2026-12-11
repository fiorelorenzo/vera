import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * An error the service answered, without the request it came from. A failed axios call carries its own request (`config.data`), which for a
 * call that sends a key, a token or a client file is that secret: nothing that reaches a state, a log or a query cache may hold it, so only
 * the answer (status and body) is kept.
 */
export function answerOnly(error: unknown): Error {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  const clean = new Error('The Settings service refused the request.') as Error & {
    response?: { status?: number; data?: unknown };
  };
  if (response) clean.response = { status: response.status, data: response.data };
  return clean;
}

type CallOptions<Body, Answer> = {
  onSuccess?: (answer: Answer, body: Body) => unknown;
  onError?: (error: unknown, body: Body) => unknown;
  onSettled?: (answer: Answer | undefined, error: unknown, body: Body) => unknown;
};

type CallState<Answer> =
  | { status: 'idle' | 'loading'; data: undefined; error: null }
  | { status: 'success'; data: Answer; error: null }
  | { status: 'error'; data: undefined; error: Error };

const IDLE = { status: 'idle', data: undefined, error: null } as const;

/**
 * The call that sends a secret: what react-query's `useMutation` gives the page (`mutate`, `mutateAsync`, `reset`, `isLoading`, `error`,
 * `data`), but the body is held only by the request it travels in. A mutation keeps its variables in the client's mutation cache until its
 * observer goes away (`reset()` does not drop them), and its error carries the request; this one keeps neither: its state is the answer,
 * the status and an error that has the service's answer only. `options` (the hook's own, run whenever the call settles, for the refresh a
 * save asks for) and the callbacks of `mutate` (run only while the component is still there) take `(answer, body)` as a mutation's do.
 */
export function useSecretCall<Body, Answer>(
  send: (body: Body) => Promise<Answer>,
  options: Pick<CallOptions<Body, Answer>, 'onSuccess'> = {},
) {
  const [state, setState] = useState<CallState<Answer>>(IDLE);
  const mounted = useRef(true);
  const latest = useRef(0);
  const sendRef = useRef(send);
  sendRef.current = send;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const mutateAsync = useCallback(async (body: Body): Promise<Answer> => {
    latest.current += 1;
    const call = latest.current;
    const current = () => mounted.current && latest.current === call;
    setState({ status: 'loading', data: undefined, error: null });
    try {
      const answer = await sendRef.current(body);
      await optionsRef.current.onSuccess?.(answer, body);
      if (current()) setState({ status: 'success', data: answer, error: null });
      return answer;
    } catch (raised) {
      const error = answerOnly(raised);
      if (current()) setState({ status: 'error', data: undefined, error });
      throw error;
    }
  }, []);

  const mutate = useCallback(
    (body: Body, callbacks: CallOptions<Body, Answer> = {}) => {
      const call = latest.current + 1;
      mutateAsync(body).then(
        (answer) => {
          if (!mounted.current || latest.current !== call) return;
          callbacks.onSuccess?.(answer, body);
          callbacks.onSettled?.(answer, null, body);
        },
        (error: unknown) => {
          if (!mounted.current || latest.current !== call) return;
          callbacks.onError?.(error, body);
          callbacks.onSettled?.(undefined, error, body);
        },
      );
    },
    [mutateAsync],
  );

  const reset = useCallback(() => {
    latest.current += 1;
    setState(IDLE);
  }, []);

  return {
    mutate,
    mutateAsync,
    reset,
    status: state.status,
    data: state.data,
    error: state.error,
    isLoading: state.status === 'loading',
    isError: state.status === 'error',
    isSuccess: state.status === 'success',
  };
}
