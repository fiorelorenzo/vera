import { useState } from 'react';
import { Button, Input } from '@librechat/client';
import { Check, Copy } from 'lucide-react';
import { Callout, CONTROL } from '../ui';
import type { MadeLink } from './invites';
import { MailNote } from './MailNote';
import type { MailState } from './MailNote';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { formatWhen } from '~/utils';

/** What the reminder under the link says: whether mail is on at all, and whether it left. */
function onceKey(mail: MailState | undefined): TranslationKeys {
  if (mail === undefined) return 'com_tenant_settings_people_link_once';
  return mail.state === 'sent'
    ? 'com_tenant_settings_people_link_once_mailed'
    : 'com_tenant_settings_people_link_once_unmailed';
}

/**
 * A link just made, shown once: the field to copy from, the day it stops working, whether it was mailed and the reminder that it is
 * not shown again. The page keeps it in memory only; the head stores a hash, so there is nothing to show a second time.
 */
export function LinkPanel({ made, language }: { made: MadeLink; language: string }) {
  const t = useLocalize();
  const [copied, setCopied] = useState(false);
  if (!made.link) {
    const left = made.mail?.state === 'sent' || made.mail?.state === 'sending';
    return (
      <>
        <p className="text-sm font-medium">
          {t(
            left
              ? 'com_tenant_settings_people_link_private'
              : 'com_tenant_settings_people_link_private_unmailed',
            { email: made.email },
          )}
        </p>
        <MailNote mail={made.mail} />
      </>
    );
  }
  const link = made.link;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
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
          value={link}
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
      <MailNote mail={made.mail} />
      <Callout tone="warn">{t(onceKey(made.mail), { email: made.email })}</Callout>
      <span role="status" className="sr-only">
        {copied ? t('com_ui_copied') : ''}
      </span>
    </>
  );
}
