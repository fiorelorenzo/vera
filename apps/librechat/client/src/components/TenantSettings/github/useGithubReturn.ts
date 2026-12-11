import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

/** What the head's callbacks put in the address when GitHub sends the person back (`api/server/routes/tenantGithub.js`). */
export type GithubReturn =
  | { kind: 'app' | 'connected' | 'installed' }
  | { kind: 'error'; reason: string };

const KINDS = ['app', 'connected', 'installed', 'error'] as const;
const REASON = /^[a-z][a-z_]{0,31}$/;
/** The parameters this reads and then removes from the address: a reload must not say it again, and a copied address must not carry it. */
const OWN = ['github', 'reason'];

/**
 * The one-line notice of a return from GitHub. Read once, when the page opens with `?github=app|connected|installed|error&reason=`, and
 * then taken out of the address (replacing the entry, so Back does not bring it back); the notice stays on the page until it is left.
 */
export function useGithubReturn(): GithubReturn | null {
  const [params, setParams] = useSearchParams();
  const [notice] = useState<GithubReturn | null>(() => {
    const kind = KINDS.find((name) => name === params.get('github'));
    if (!kind) return null;
    if (kind !== 'error') return { kind };
    const reason = params.get('reason') ?? '';
    return { kind, reason: REASON.test(reason) ? reason : 'failed' };
  });
  useEffect(() => {
    if (!OWN.some((name) => params.has(name))) return;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const name of OWN) next.delete(name);
        return next;
      },
      { replace: true },
    );
    // Once: the notice was read on the first render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return notice;
}
