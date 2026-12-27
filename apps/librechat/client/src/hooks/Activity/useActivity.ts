/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The store of what the assistant is doing, one value per conversation, and the one place that writes it.
 * Readers (`useActivity`) never write; `useActivitySync` is mounted once, in `Presentation` inside the browser provider
 * (it needs the live browser feed), and derives the value from the sources with `reduceActivity`.
 */
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { atomFamily } from 'jotai/utils';
import { useRecoilValue } from 'recoil';
import { Constants, ContentTypes, QueryKeys } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import {
  isSubmittingFamily,
  pendingApprovalActionFamily,
  retainSubagentProgress,
  subagentProgressByToolCallId,
  subagentProgressKey,
} from '@librechat/chat/react';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import store from '~/store';
import { IDLE_ACTIVITY, nextFeedExpiry, reduceActivity } from './activityModel';
import type { ActivityFeed, ActivityInputs, ActivityState } from './activityModel';

const activityFamily = atomFamily((_conversationId: string) => atom<ActivityState>(IDLE_ACTIVITY));

/** What the assistant is doing in a conversation. Read only. */
export function useActivity(conversationId: string | null | undefined): ActivityState {
  return useAtomValue(activityFamily(conversationId ?? Constants.NEW_CONVO));
}

/** The newest assistant message of a list, and whether it ended in an error. */
function newestResponse(messages: readonly TMessage[] | undefined) {
  const last = messages?.[messages.length - 1];
  if (last == null || last.isCreatedByUser) {
    return {
      parts: [] as NonNullable<TMessage['content']>,
      errored: false,
      request: last?.messageId ?? null,
    };
  }
  const parts = last.content ?? [];
  const errored = last.error === true || parts.some((part) => part?.type === ContentTypes.ERROR);
  return { parts, errored, messageId: last.messageId, request: last.parentMessageId ?? null };
}

/**
 * The live transcript of each subagent call of a response, by the call's index: what the stream folds from the helper's own
 * updates, the same the helper's thread panel draws. Nothing is fetched and no new channel is opened.
 */
function useHelperParts(
  messageId: string | undefined,
  parts: ActivityInputs['parts'],
): NonNullable<ActivityInputs['helpers']> {
  /** `[index, key]` of each subagent call, as a string so that a streamed delta with the same calls changes nothing. */
  const signature = JSON.stringify(
    parts.flatMap((part, index) => {
      if (messageId == null || part?.type !== ContentTypes.TOOL_CALL) {
        return [];
      }
      const call = part[ContentTypes.TOOL_CALL] as { id?: string; name?: string } | undefined;
      return call?.name === Constants.SUBAGENT && call.id
        ? [[index, subagentProgressKey(messageId, call.id, index)]]
        : [];
    }),
  );
  const calls = useMemo(() => JSON.parse(signature) as Array<[number, string]>, [signature]);
  const store = useStore();
  useEffect(() => {
    const releases = calls.map(([, key]) => retainSubagentProgress(store, key));
    return () => releases.forEach((release) => release());
  }, [calls, store]);
  const transcripts = useMemo(
    () =>
      atom((get) => {
        const live = new Map<number, ActivityInputs['parts']>();
        for (const [index, key] of calls) {
          const content = get(subagentProgressByToolCallId(key))?.contentParts;
          if (content != null && content.length > 0) {
            live.set(index, content as ActivityInputs['parts']);
          }
        }
        return live;
      }),
    [calls],
  );
  return useAtomValue(transcripts);
}

/** The one writer. `feed` is the live browser service's activity feed (`null` where there is none). */
export function useActivitySync(feed: ActivityFeed | null): void {
  const conversationId = useRecoilValue(store.conversationIdByIndex(0)) ?? Constants.NEW_CONVO;
  const submitting = useAtomValue(isSubmittingFamily(0));
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const setState = useSetAtom(activityFamily(conversationId));
  const state = useAtomValue(activityFamily(conversationId));
  const { data: messages } = useQuery<TMessage[]>([QueryKeys.messages, conversationId], {
    enabled: false,
  });
  const { asks } = useTenantAsks();
  const [tick, setTick] = useState(0);

  const response = useMemo(() => newestResponse(messages), [messages]);
  const helpers = useHelperParts(response.messageId, response.parts);
  const pending = useMemo(() => asks.filter((ask) => ask.status === 'pending'), [asks]);

  // The feed ages by itself: a profile stops being driven some seconds after its tabs last moved, with no new event to say so.
  useEffect(() => {
    const left = nextFeedExpiry(feed, Date.now());
    if (left == null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setTick((value) => value + 1), left + 25);
    return () => window.clearTimeout(timer);
  }, [feed, tick]);

  useEffect(() => {
    const next = reduceActivity(state, {
      submitting,
      parts: response.parts,
      failed: response.errored && !submitting,
      pendingAction,
      asks: pending.map((ask) => ({ profile: ask.profile })),
      feed,
      now: Date.now(),
      helpers,
      request: response.request,
    });
    if (next !== state) {
      setState(next);
    }
  }, [state, setState, submitting, response, helpers, pendingAction, pending, feed, tick]);
}
