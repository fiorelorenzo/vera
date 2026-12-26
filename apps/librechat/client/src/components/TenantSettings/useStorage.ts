import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useSecretCall } from './useSecretCall';

/**
 * The Storage area's calls (`docs/develop/servers/file-storage.md`, "From Settings"). Under the Settings area's own cache key, so a save refreshes it. The
 * service decides who may change or test the store and how many files each holds; the head draws what it answers.
 */
const KEY = ['tenant-settings', 'storage'] as const;
const url = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;

export type FileCounts = { local: number; s3: number; azure_blob: number };

export type StorageAnswer = {
  ok: boolean;
  /** The installation's owner: the one who may change where the files are kept, or test a store. */
  owner: boolean;
  /** How many files each store holds, avatars aside, or null when the head did not say. */
  files: FileCounts | null;
  saved: { accessKeyId: string | null; secretAccessKey: boolean; connectionString: boolean };
};

export type StorageDraft = {
  kind: 's3' | 'azure-blob';
  bucket?: string;
  region?: string;
  endpoint?: string;
  account?: string;
  container?: string;
  auth: 'key' | 'role' | 'connection' | 'identity';
  accessKeyId?: string;
  secretAccessKey?: string;
  connectionString?: string;
};

export type StepResult = 'ok' | 'failed' | 'skipped';

export type StorageTest = {
  ok: boolean;
  kind: 's3' | 'azure-blob';
  name: string;
  at: string;
  steps: Record<'write' | 'read' | 'delete' | 'unsigned', StepResult>;
  failure: null | {
    code: string;
    step?: string;
    permission?: string;
    status?: number;
    answer?: string;
  };
  reason: string | null;
};

export const useStorage = () =>
  useQuery<StorageAnswer>(KEY, () => request.get(url('/storage')), {
    staleTime: 10_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

/** Carries what was typed and not saved, so it is sent without being held (`useSecretCall`). */
export const useStorageTest = () =>
  useSecretCall<StorageDraft, StorageTest>((draft) => request.post(url('/storage/test'), draft));
