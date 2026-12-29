import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** The last result of the installation's own check (`docs/develop/servers/settings.md`, `GET /v1/health`): read only, asked again every minute, the way the check runs. */
const KEY = ['tenant-settings', 'health'] as const;

export type HealthCheck = {
  name: string;
  status: 'ok' | 'broken';
  /** The check's own sentence, set while it is broken or has just failed once. */
  reason: string | null;
  /** When it last changed between working and not. */
  since: string | null;
  /** The owner was pushed about this break. */
  told: boolean;
};

/** A line of the tenant file that does nothing: `access_agents` with one builder, naming the roles the line's removal needs changed. */
export type HealthWarning = { code: 'access_agents'; roles: string[] };

export type HealthAnswer =
  | { enabled: false; warnings?: HealthWarning[] }
  | {
      warnings?: HealthWarning[];
      enabled: true;
      /** `null` before the first pass. */
      checkedAt: string | null;
      /** The last pass is older than a few minutes: the check itself is not running. */
      stale: boolean;
      ok: boolean;
      /** Broken parts first. */
      checks: HealthCheck[];
    };

export const HEALTH_POLL_MS = 60_000;

export const useHealth = () =>
  useQuery<HealthAnswer>(KEY, () => request.get(`${apiBaseUrl()}/api/tenant/settings/health`), {
    staleTime: HEALTH_POLL_MS / 2,
    refetchInterval: HEALTH_POLL_MS,
    retry: false,
  });
