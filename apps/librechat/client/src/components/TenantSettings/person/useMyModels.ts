/**
 * TENANT-ONLY. The person's own list of what runs on their plans (`GET`/`PUT /api/tenant/accounts/jobs`): the Settings service's
 * answers for every kind of work, and the one choice the person makes in it.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { Service } from '../models/kinds';
import { refreshHead } from '../refreshHead';

export type MyModel = {
  /** The model's own id, and its label (the id again where the file gives it none). */
  id: string;
  label: string;
  tier: 'small' | 'middle' | 'strong';
  providerId: string;
  providerLabel: string;
  /** The plan, when the provider is one. */
  service?: Service;
};

export type MyJob = {
  id: string;
  group: 'answer' | 'behind' | 'alone';
  /** The locale key of the job's name; a voice's job is named by the voice. */
  name?: string;
  voice?: string;
  /** A voice job's name in the file, for a voice the person cannot talk to, which the startup config does not list. */
  label?: string;
  help: string;
  /** The model it runs on (a key of `models`), null when it stopped or follows another. */
  ref: string | null;
  source: 'person' | 'administrator' | 'automatic' | 'chat' | 'follows' | null;
  follows?: 'conversation' | 'voice';
  stopped?: { reason: string; service?: Service };
  paused?: { resetsAt: string | null };
  choosable: boolean;
  /** The model the person chose, and why it is not the one that runs. */
  chosen: string | null;
  refused?: string;
  /** What it runs on without their choice. */
  automatic: string | null;
  options: string[];
};

export type MyModelsAnswer = {
  proxy: { state: 'up' | 'down' | 'off' };
  models: Record<string, MyModel>;
  chatProvider: string | null;
  jobs: MyJob[];
};

const KEY = ['tenant-my-models'] as const;
const url = () => `${apiBaseUrl()}/api/tenant/accounts/jobs`;

export function useMyModels() {
  return useQuery<MyModelsAnswer>(KEY, () => request.get(url()), {
    retry: 1,
    refetchOnWindowFocus: false,
  });
}

/** Sets the model of one job (`ref: null` goes back to automatic); the composer's chip reads it from the startup config. */
export function useSetMyModel() {
  const client = useQueryClient();
  return useMutation<MyModelsAnswer, unknown, { job: string; ref: string | null }>(
    (body) => request.put(url(), body),
    {
      onSuccess: (answer) => {
        client.setQueryData(KEY, answer);
        return refreshHead(client);
      },
    },
  );
}
