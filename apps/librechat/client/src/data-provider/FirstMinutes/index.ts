/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The screen a new account is at, whether a model can answer it, and whether choosing the models is theirs.
 */
import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** The four screens, in order: the head's list is the same (`api/server/services/firstMinutes.js`). */
export const FIRST_MINUTES_STEPS = ['look', 'answer', 'tools', 'notify'] as const;
export type FirstMinutesStep = (typeof FIRST_MINUTES_STEPS)[number];

export type FirstMinutes = { step: FirstMinutesStep | null; ready: boolean; admin: boolean };

export const FIRST_MINUTES_KEY = ['tenant', 'first-minutes'] as const;

const url = () => `${apiBaseUrl()}/api/tenant/first-minutes`;

export function useFirstMinutesQuery(enabled: boolean) {
  return useQuery<FirstMinutes>(FIRST_MINUTES_KEY, () => request.get<FirstMinutes>(url()), {
    enabled,
    retry: false,
    /* Read afresh each time the screens open, and on coming back from a tab: the other device may be further on. */
    cacheTime: 0,
  });
}

export const saveFirstMinutesStep = (step: FirstMinutesStep) => request.put(url(), { step });

export const endFirstMinutes = () => request.delete(url());
