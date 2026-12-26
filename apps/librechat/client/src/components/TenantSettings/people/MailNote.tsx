import { CircleAlert, MailCheck } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** What the head says became of a mail (`api/server/services/tenantMail.js`). */
export type MailState = {
  state: 'sent' | 'bounced' | 'refused' | 'unreachable' | 'limited' | 'sending' | 'off' | 'skipped';
  reason?: string;
  code?: number;
};

/** The words for why a mail did not leave, by the state and the reason the head gives. */
export function mailProblemKey({ state, reason }: MailState): TranslationKeys {
  if (state === 'bounced') return 'com_tenant_settings_mail_problem_bounced';
  if (state === 'limited') return 'com_tenant_settings_mail_problem_limited';
  if (state === 'unreachable') return 'com_tenant_settings_mail_problem_unreachable';
  if (reason === 'auth') return 'com_tenant_settings_mail_problem_auth';
  if (reason === 'tls') return 'com_tenant_settings_mail_problem_tls';
  if (reason === 'sender') return 'com_tenant_settings_mail_problem_sender';
  return 'com_tenant_settings_mail_problem_refused';
}

/**
 * One line beside an invitation: that it was mailed, or why it was not, with a colour, an icon and words. Nothing while mail is off or the
 * send is still going.
 */
export function MailNote({ mail, className }: { mail?: MailState; className?: string }) {
  const localize = useLocalize();
  if (!mail || mail.state === 'off' || mail.state === 'skipped' || mail.state === 'sending') {
    return null;
  }
  const sent = mail.state === 'sent';
  const Icon = sent ? MailCheck : CircleAlert;
  return (
    <p
      className={cn(
        'flex items-start gap-1.5 text-xs',
        sent ? 'text-text-secondary' : 'text-status-error',
        className,
      )}
      data-testid="mail-note"
    >
      <Icon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0">
        {sent
          ? localize('com_tenant_settings_mail_sent')
          : localize('com_tenant_settings_mail_not_sent', {
              why: localize(mailProblemKey(mail)),
            })}
      </span>
    </p>
  );
}
