import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { LINKED_KEY, linkedUrl } from './useLinkedAccounts';
import { flowPollInterval, isFlowActive } from './linked/ops';
import type { Flow, InputField } from './linked/ops';

/**
 * One pairing of WhatsApp or Telegram, from the service's start to its answer (LOR-782): the flow it opens, what the person types into
 * it (a number, a code, a password), the flow read every two seconds while it goes on, and the cancel of one left open. What is typed is
 * only ever the body of the request that sends it: it is sent with a plain call (no mutation, which would keep the variables), it is not
 * in a query key, a URL, this state or a log, and an error keeps the service's sentence, not the request.
 */

const FLOW_KEY = ['tenant-settings', 'linked-accounts', 'flow'] as const;

type FlowAnswer = { flow: Flow };

export type LinkFlow = {
  flow: Flow | null;
  /** When the current answer arrived, in ms, so a wait is counted down from then. */
  arrivedAt: number;
  starting: boolean;
  sending: boolean;
  startError: unknown;
  inputError: unknown;
  pollError: unknown;
  /** Takes up an open flow (a reloaded page found it) or asks the service for a new one. */
  begin: (body: Record<string, unknown>, resume: Flow | null) => void;
  /** Sends what the flow awaits. */
  send: (field: InputField, value: string) => void;
  /** Cancels the flow at the service when it is still going; always forgets it here. */
  leave: () => void;
};

export function useLinkFlow(): LinkFlow {
  const queryClient = useQueryClient();
  const [flow, setFlowState] = useState<Flow | null>(null);
  const [arrivedAt, setArrivedAt] = useState(0);
  const [sending, setSending] = useState(false);
  const [inputError, setInputError] = useState<unknown>(null);
  // A read that failed (the flow is gone, the service is down) ends the polling: the person sees why and starts again.
  const [pollError, setPollError] = useState<unknown>(null);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  // A read that left before the last answer of the page and came back after it is older than that answer: it is dropped.
  const version = useRef(0);
  const setFlow = useCallback((next: Flow | null) => {
    version.current += 1;
    setFlowState(next);
    setArrivedAt(Date.now());
  }, []);

  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<unknown>(null);
  const cancel = useMutation<unknown, unknown, string>((id) =>
    request.delete(linkedUrl(`/flows/${id}`)),
  );

  useQuery<FlowAnswer & { seen: number }>(
    [...FLOW_KEY, flow?.id],
    async () => {
      const seen = version.current;
      const answer: FlowAnswer = await request.get(linkedUrl(`/flows/${flow?.id}`));
      return { flow: answer.flow, seen };
    },
    {
      enabled: flow !== null && isFlowActive(flow.status) && pollError === null,
      retry: false,
      staleTime: 0,
      cacheTime: 0,
      refetchInterval: (data) => flowPollInterval(data?.flow),
      onSuccess: (answer) => {
        if (answer.seen === version.current) setFlow(answer.flow);
      },
      onError: (error) => setPollError(error),
    },
  );

  // The list is read again once, when the flow ends with a link.
  const linked = flow?.status === 'linked';
  const refreshed = useRef(false);
  useEffect(() => {
    if (linked && !refreshed.current) {
      refreshed.current = true;
      queryClient.invalidateQueries(LINKED_KEY);
    }
  }, [linked, queryClient]);

  const begin = (body: Record<string, unknown>, resume: Flow | null) => {
    refreshed.current = false;
    setPollError(null);
    setInputError(null);
    setStartError(null);
    if (resume) {
      setFlow(resume);
      return;
    }
    setStarting(true);
    setStartError(null);
    request
      .post(linkedUrl('/flows'), body)
      .then((answer: FlowAnswer) => {
        if (live.current) setFlow(answer.flow);
      })
      .catch((error: unknown) => {
        if (live.current) setStartError(error);
      })
      .finally(() => {
        if (live.current) setStarting(false);
      });
  };

  const send = (field: InputField, value: string) => {
    if (!flow) return;
    setSending(true);
    setInputError(null);
    request
      .post(linkedUrl(`/flows/${flow.id}/input`), { field, value })
      .then((answer: FlowAnswer) => {
        if (live.current) setFlow(answer.flow);
      })
      .catch((error: unknown) => {
        if (live.current) setInputError(error);
      })
      .finally(() => {
        if (live.current) setSending(false);
      });
  };

  const leave = () => {
    if (flow && isFlowActive(flow.status)) cancel.mutate(flow.id);
    version.current += 1;
    setFlowState(null);
    setPollError(null);
    setInputError(null);
    setStartError(null);
  };

  return {
    flow,
    arrivedAt,
    starting,
    sending,
    startError,
    inputError,
    pollError,
    begin,
    send,
    leave,
  };
}

/** The key of Telegram's app, sent once: the hash is in this request's body and nowhere else. */
export async function saveTelegramKey(
  apiId: string,
  apiHash: string,
): Promise<{ job: { id: string } }> {
  return request.put(linkedUrl('/telegram/key'), { apiId, apiHash });
}
