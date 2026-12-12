import { useState } from 'react';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Callout } from '../ui';
import { problemText } from '../useTenantSettings';
import { useTestConnector } from '../useBrowsers';
import type { ConnectorTest } from '../useBrowsers';

export type Verdict =
  | { ok: true; tools?: number }
  | { ok: false; code?: string; status?: number; reason?: string };

/** The label key of a test failure code the service names (`src/services/settings/connector-test.mjs` and `settings.mjs`). */
export const TEST_CODES: Record<string, TranslationKeys> = {
  bad_url: 'com_tenant_settings_connectors_test_code_bad_url',
  blocked: 'com_tenant_settings_connectors_test_code_blocked',
  bad_key: 'com_tenant_settings_connectors_test_code_bad_key',
  bad_header: 'com_tenant_settings_connectors_test_code_bad_header',
  no_key: 'com_tenant_settings_connectors_test_code_no_key',
  auth: 'com_tenant_settings_connectors_test_code_auth',
  redirect: 'com_tenant_settings_connectors_test_code_redirect',
  not_mcp: 'com_tenant_settings_connectors_test_code_not_mcp',
  not_speaking: 'com_tenant_settings_connectors_test_code_not_speaking',
  handshake: 'com_tenant_settings_connectors_test_code_handshake',
  certificate: 'com_tenant_settings_connectors_test_code_certificate',
  unreachable: 'com_tenant_settings_connectors_test_code_unreachable',
};

/** The service's answer as a verdict the page words. */
export const verdictOf = (result: ConnectorTest): Verdict =>
  result.ok
    ? { ok: true, tools: result.tools }
    : { ok: false, code: result.code, status: result.status, reason: result.reason };

/** What a test said, in the person's words: how many tools answered, or what failed. `failKey` is the sentence the failure goes into. */
export function TestOutcome({
  verdict,
  failKey = 'com_tenant_settings_connectors_test_fail',
}: {
  verdict: Verdict | null;
  failKey?: TranslationKeys;
}) {
  const localize = useLocalize();
  if (verdict === null) return null;
  if (verdict.ok) {
    return (
      <Callout tone="ok" role="status">
        {verdict.tools === undefined
          ? localize('com_tenant_settings_connectors_test_ok')
          : localize('com_tenant_settings_connectors_test_ok_tools', { count: verdict.tools })}
      </Callout>
    );
  }
  const key = verdict.code ? TEST_CODES[verdict.code] : undefined;
  const reason =
    key != null
      ? localize(key, { status: verdict.status ?? '' })
      : verdict.reason || localize('com_tenant_settings_connectors_test_unknown');
  return (
    <Callout tone="warn" role="status">
      {localize(failKey, { reason })}
    </Callout>
  );
}

/**
 * The test of a connector already saved: the service reaches its saved address with its saved key (neither leaves the service) and says
 * how many tools answered or what failed. It changes nothing, so it needs no confirmation; the result stays until the next test.
 */
export function useConnectorTest(server: string) {
  const test = useTestConnector();
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const run = () => {
    setVerdict(null);
    test.mutate(
      { server },
      {
        onSuccess: (result) => setVerdict(verdictOf(result)),
        onError: (error) => setVerdict({ ok: false, reason: problemText(error) || undefined }),
      },
    );
  };
  return { run, busy: test.isLoading, verdict };
}
