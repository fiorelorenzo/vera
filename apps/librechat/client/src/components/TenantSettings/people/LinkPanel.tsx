import { useState } from 'react';
import { Button, Input } from '@librechat/client';
import { Check, Copy } from 'lucide-react';
import { Callout, CONTROL } from '../ui';
import type { MadeLink } from './invites';
import { useLocalize } from '~/hooks';
import { formatWhen } from '~/utils';

/**
 * A link just made, shown once: the field to copy from, the day it stops working and the reminder that it is not shown again and
 * that no email was sent. The page keeps it in memory only; the head stores a hash, so there is nothing to show a second time.
 */
export function LinkPanel({ made, language }: { made: MadeLink; language: string }) {
  const t = useLocalize();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(made.link);
      setCopied(true);
    } catch {
      // No clipboard (an insecure page): the field is selected, so the person can copy it by hand.
      (document.getElementById('people-link-field') as HTMLInputElement | null)?.select();
    }
  };
  return (
    <>
      <p className="text-sm font-medium">
        {t('com_tenant_settings_people_link_made', { email: made.email })}
      </p>
      <div className="flex flex-wrap gap-2">
        <Input
          id="people-link-field"
          readOnly
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          aria-label={t('com_tenant_settings_people_link_field', { email: made.email })}
          className={`${CONTROL} min-w-0 flex-1 basis-60 font-mono text-xs`}
          value={made.link}
          onFocus={(e) => e.currentTarget.select()}
        />
        <Button type="button" variant="outline" className="min-h-11" onClick={copy}>
          {copied ? (
            <Check className="mr-1.5 h-4 w-4" aria-hidden="true" />
          ) : (
            <Copy className="mr-1.5 h-4 w-4" aria-hidden="true" />
          )}
          {copied ? t('com_ui_copied') : t('com_ui_copy_link')}
        </Button>
      </div>
      <p className="text-text-secondary text-sm">
        {t('com_tenant_settings_people_link_until', {
          date: formatWhen(made.expiresAt, language),
        })}
      </p>
      <Callout tone="warn">
        {t('com_tenant_settings_people_link_once', { email: made.email })}
      </Callout>
      <span role="status" className="sr-only">
        {copied ? t('com_ui_copied') : ''}
      </span>
    </>
  );
}
