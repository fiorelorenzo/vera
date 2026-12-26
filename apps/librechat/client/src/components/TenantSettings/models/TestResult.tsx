import { useState } from 'react';
import { CircleCheck, Info, TriangleAlert } from 'lucide-react';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import { ENTER } from '../ui';
import { problemText, useTestModel } from '../useTenantSettings';
import type { ModelTest, ModelTestBody } from '../useTenantSettings';

export type ModelVerdict =
  | {
      ok: true;
      latencyMs?: number;
      models?: Array<{ id: string; label?: string }>;
      listed?: boolean;
      bedrock?: BedrockTest;
    }
  | { ok: false; code?: string; status?: number; reason?: string; bedrock?: BedrockTest };

/** What a test of a Bedrock provider also says: where it asked, who AWS says is calling, and each model's own outcome. */
type BedrockTest = Pick<ModelTest, 'region' | 'identity' | 'checks'>;

/** The label key of a failure code the service names (`POST /models/test`, `docs/develop/servers/settings.md`). */
export const MODEL_TEST_CODES = {
  no_key: 'com_tenant_settings_models_test_code_no_key',
  bad_key: 'com_tenant_settings_models_test_code_bad_key',
  bad_url: 'com_tenant_settings_models_test_code_bad_url',
  blocked: 'com_tenant_settings_models_test_code_blocked',
  certificate: 'com_tenant_settings_models_test_code_certificate',
  unreachable: 'com_tenant_settings_models_test_code_unreachable',
  timeout: 'com_tenant_settings_models_test_code_timeout',
  auth: 'com_tenant_settings_models_test_code_auth',
  not_found: 'com_tenant_settings_models_test_code_not_found',
  rate_limited: 'com_tenant_settings_models_test_code_rate_limited',
  refused: 'com_tenant_settings_models_test_code_refused',
  server: 'com_tenant_settings_models_test_code_server',
  not_testable: 'com_tenant_settings_models_test_code_not_testable',
  no_model: 'com_tenant_settings_models_test_code_no_model',
  wrong_region: 'com_tenant_settings_models_test_code_wrong_region',
  unknown_model: 'com_tenant_settings_models_test_code_unknown_model',
  access_denied: 'com_tenant_settings_models_test_code_access_denied',
  expired: 'com_tenant_settings_models_test_code_expired',
  bad_credential: 'com_tenant_settings_models_test_code_bad_credential',
  no_credential: 'com_tenant_settings_models_test_code_no_credential',
  needs_profile: 'com_tenant_settings_models_test_code_needs_profile',
} as const satisfies Record<string, TranslationKeys>;

/** The service's answer as a verdict the page words. */
export const verdictOf = (result: ModelTest): ModelVerdict => {
  const bedrock = result.checks
    ? { bedrock: { region: result.region, identity: result.identity, checks: result.checks } }
    : {};
  return result.ok
    ? {
        ok: true,
        latencyMs: result.latencyMs,
        models: result.models,
        listed: result.modelsListed,
        ...bedrock,
      }
    : { ok: false, code: result.code, status: result.status, reason: result.reason, ...bedrock };
};

/** The sentence for a failure: the code's own words, the English reason only when the code is one this page does not know. */
export function failureText(
  localize: (key: TranslationKeys, values?: Record<string, string | number>) => string,
  code: string | undefined,
  reason: string | undefined,
): string {
  const key =
    code !== undefined && Object.hasOwn(MODEL_TEST_CODES, code)
      ? MODEL_TEST_CODES[code as keyof typeof MODEL_TEST_CODES]
      : undefined;
  return key ? localize(key) : reason || localize('com_tenant_settings_models_test_code_unknown');
}

/** One line per Bedrock model, then the region and the caller. Model ids, regions and ARNs are AWS's names, shown as they are. */
function BedrockLines({ test }: { test: BedrockTest }) {
  const localize = useLocalize();
  return (
    <ul className="mt-1 space-y-1 text-xs">
      {test.checks?.map((check) => (
        <li key={check.model}>
          <span className="block font-mono break-all">{check.model}</span>
          <span className="block break-words">
            {check.ok
              ? localize('com_tenant_settings_models_last_ms', {
                  ms: Math.round(check.latencyMs ?? 0),
                })
              : failureText(localize, check.code, check.reason)}
          </span>
        </li>
      ))}
      <li className="break-words">
        {localize('com_tenant_settings_models_test_region', { region: test.region ?? '' })}
      </li>
      <li className="break-words">
        {test.identity
          ? localize('com_tenant_settings_models_test_identity', { identity: test.identity })
          : localize('com_tenant_settings_models_test_identity_unknown')}
      </li>
    </ul>
  );
}

/**
 * What a test said, in words with an icon and a colour: it worked (how fast, how many models were offered), nothing can be tested from
 * here for this kind (a note, not a failure), or what failed. It never shows the provider's own wording unless the code is unknown.
 */
export function ModelTestOutcome({ verdict }: { verdict: ModelVerdict | null }) {
  const localize = useLocalize();
  if (verdict === null) return null;
  const note = !verdict.ok && verdict.code === 'not_testable';
  let tone = 'border-status-warning-border bg-status-warning-subtle';
  let Icon = TriangleAlert;
  if (verdict.ok) {
    tone = 'border-status-success-border bg-status-success-subtle';
    Icon = CircleCheck;
  } else if (note) {
    tone = 'border-status-info-border bg-status-info-subtle';
    Icon = Info;
  }
  // Each Bedrock model says its own failure below, so the headline only counts them.
  const checks = verdict.bedrock?.checks;
  const failed = checks?.filter((check) => !check.ok).length ?? 0;
  let failure = '';
  if (!verdict.ok) {
    failure =
      checks && failed > 0
        ? localize('com_tenant_settings_models_test_models_failed', {
            failed,
            total: checks.length,
          })
        : localize('com_tenant_settings_models_test_fail', {
            reason: failureText(localize, verdict.code, verdict.reason),
          });
  }
  return (
    <div
      role="status"
      className={cn(
        'text-text-primary flex items-start gap-2 rounded-lg border px-3 py-2 text-sm',
        tone,
        ENTER,
      )}
    >
      <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0">
        <p className="break-words">
          {verdict.ok ? (
            <>
              {verdict.latencyMs !== undefined
                ? localize('com_tenant_settings_models_test_ok_ms', {
                    ms: Math.round(verdict.latencyMs),
                  })
                : localize('com_tenant_settings_models_test_ok')}
              {verdict.models !== undefined && verdict.models.length > 0
                ? ` ${localize('com_tenant_settings_models_test_listed', { count: verdict.models.length })}`
                : ''}
              {verdict.listed === false
                ? ` ${localize('com_tenant_settings_models_test_not_listed')}`
                : ''}
            </>
          ) : (
            failure
          )}
        </p>
        {verdict.bedrock ? <BedrockLines test={verdict.bedrock} /> : null}
      </div>
    </div>
  );
}

/**
 * The test of a provider already saved, by its id: the service uses the stored key (it never leaves the service) and, when asked for a
 * model, that one. It changes nothing. The service keeps the result, which the row reads from the state; this one stays until the next test.
 */
export function useProviderTest(provider: string) {
  const test = useTestModel();
  const [verdict, setVerdict] = useState<ModelVerdict | null>(null);
  const run = (body: Omit<Extract<ModelTestBody, { provider: string }>, 'provider'> = {}) => {
    setVerdict(null);
    test.mutate(
      { provider, ...body },
      {
        onSuccess: (result) => setVerdict(verdictOf(result)),
        onError: (error) => setVerdict({ ok: false, reason: problemText(error) || undefined }),
      },
    );
  };
  return { run, busy: test.isLoading, verdict };
}
