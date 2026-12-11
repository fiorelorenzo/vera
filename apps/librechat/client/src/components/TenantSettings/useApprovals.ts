import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** omp's own approval modes, least permissive first (`packages/core/approval.mjs`). */
export type ApprovalMode = 'always-ask-cached' | 'always-ask' | 'write' | 'yolo';

export type ApprovalSettings = {
  mode: ApprovalMode;
  /** Shell commands that always ask. */
  ask: string[];
  /** Shell commands that never ask. */
  allow: string[];
  /** Folders that always ask. */
  restrictedFolders: string[];
};

export type ApprovalsAnswer = {
  /** What the person chose, over the installation's default, before their role cut it. */
  settings: ApprovalSettings;
  /** Which fields they set themself; the rest is the installation's default. */
  set: Record<keyof ApprovalSettings, boolean>;
  defaults: ApprovalSettings;
  /** What their role leaves of the choice: the most permissive mode they may pick, and whether they may name commands that never ask. */
  cap: { maxMode: ApprovalMode | null; allowPatterns: boolean };
  /** Whether the cap cuts what they chose when an assignment starts. */
  limited: { mode: boolean; allow: boolean };
  /** What an assignment of theirs is started with. */
  effective: ApprovalSettings;
  modes: ApprovalMode[];
};

/** A change: each field a value, or `null` for the installation's default. */
export type ApprovalChange = {
  [K in keyof ApprovalSettings]?: ApprovalSettings[K] | null;
};

/** Own cache key, like the other tenant reads: nothing else invalidates it. */
export const APPROVALS_KEY = ['tenant-approvals'] as const;
const url = () => `${apiBaseUrl()}/api/tenant/approvals`;

/** The person's own approval settings; `enabled` is false where the section is not offered, so nothing asks. */
export function useApprovals(enabled = true) {
  return useQuery<ApprovalsAnswer>(APPROVALS_KEY, () => request.get(url()), {
    enabled,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

/** Saved at once, as a service call: the answer is the person's settings as they now stand, so the screen is not read again. */
export function useChangeApprovals() {
  const queryClient = useQueryClient();
  return useMutation<ApprovalsAnswer, unknown, ApprovalChange>(
    (change) => request.put(url(), change),
    { onSuccess: (answer) => queryClient.setQueryData(APPROVALS_KEY, answer) },
  );
}
