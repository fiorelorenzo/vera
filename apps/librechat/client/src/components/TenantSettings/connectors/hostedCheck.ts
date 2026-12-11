import { useState } from 'react';
import { useLocalize } from '~/hooks';
import { problemText } from '../useTenantSettings';
import type { Verdict } from './TestResult';
import { useCheckConnector } from './wizard/api';
import type { CheckAnswer } from './wizard/api';
import { codeKey } from './wizard/common';

/**
 * The check of a Google account of the installation (LOR-800), from its row. The service does not test an account from its side (it runs on the
 * installation's own loopback address and signs in inside the container), so the head makes the call as the person: the connection, the tools and,
 * when the catalog gives one, its one read call. The head records the outcome with the service, so the row reads it back from the state.
 */
export function useHostedCheck(
  server: string,
  call?: { tool?: string; arguments?: Record<string, unknown> },
) {
  const localize = useLocalize();
  const check = useCheckConnector();
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const said = (answer: CheckAnswer): Verdict => {
    if (answer.state === 'needs_sign_in') {
      return { ok: false, reason: localize('com_tenant_settings_cw_check_needs_sign_in') };
    }
    if (answer.ok && answer.state === 'connected' && answer.call?.ok !== false) {
      return { ok: true, tools: answer.tools.length };
    }
    const key = codeKey(answer.code);
    return { ok: false, reason: key ? localize(key, { status: '' }) : answer.reason };
  };
  const run = () => {
    setVerdict(null);
    check.mutate(
      { server, ...(call?.tool ? { tool: call.tool, arguments: call.arguments ?? {} } : {}) },
      {
        onSuccess: (answer) => setVerdict(said(answer)),
        onError: (error) => setVerdict({ ok: false, reason: problemText(error) || undefined }),
      },
    );
  };
  return { run, busy: check.isLoading, verdict };
}
