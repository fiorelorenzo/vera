/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Somebody who is only in a team").
 *
 * In place of the composer while somebody who is only in a team holds no key of their own: nothing of the installation's answers
 * them, so they are told plainly and led to the form that takes a key.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@librechat/client';
import { useGetStartupConfig } from '~/data-provider';
import { Callout } from '~/components/TenantSettings/ui';
import useIsPerson from '~/utils/person';
import { useLocalize } from '~/hooks';

function ComposerOrKey({ children }: { children: ReactNode }) {
  const localize = useLocalize();
  const { data } = useGetStartupConfig();
  /* Only once the head has said which keys they hold: the composer is never taken away on a guess. */
  if (data?.modelChoices == null || data.modelChoices.length > 0) {
    return <>{children}</>;
  }
  return (
    <div
      className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 pb-4"
      data-testid="own-key-needed"
    >
      <Callout tone="info">{localize('com_person_key_needed')}</Callout>
      <Button asChild variant="primary" className="min-h-11 self-start">
        <Link to="/settings?area=my-models">{localize('com_person_key_add')}</Link>
      </Button>
    </div>
  );
}

export default function KeyNeeded({ children }: { children: ReactNode }) {
  return useIsPerson() ? <ComposerOrKey>{children}</ComposerOrKey> : <>{children}</>;
}
