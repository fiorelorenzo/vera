import { Button } from '@librechat/client';
import { Callout, SAVE, StepDialog } from '../ui';
import { LinkPanel } from './LinkPanel';
import { linkProblemKey, useMakeLink } from './invites';
import type { InviteState, LinkKind } from './invites';
import { useLocalize } from '~/hooks';

type Props = {
  open: boolean;
  onClose: () => void;
  email: string;
  kind: LinkKind;
  /** The role the person is in, for the sentence that says what they arrive as. */
  roleName: string | null;
  state: InviteState | undefined;
  language: string;
};

/**
 * One link for a person already in the list: the first one for someone with no account (an invite) or a new one for someone
 * who lost their password (a reset). Two moments: what the link will do, then the link, shown once. The parent mounts it
 * with a new `key` per opening, so the second opening never shows the first link.
 */
export function LinkDialog({ open, onClose, email, kind, roleName, state, language }: Props) {
  const t = useLocalize();
  const make = useMakeLink();
  const hours = state?.lifetimeHours[kind] ?? (kind === 'invite' ? 168 : 24);
  const google = state?.passwords === false;
  const made = make.data;

  const ask = (() => {
    if (kind === 'reset') {
      return t('com_tenant_settings_people_link_ask_reset', { email, hours });
    }
    const values = { email, role: roleName ?? '', days: Math.round(hours / 24) };
    return google
      ? t('com_tenant_settings_people_link_ask_invite_google', values)
      : t('com_tenant_settings_people_link_ask_invite', values);
  })();

  return (
    <StepDialog
      open={open}
      onOpenChange={(next) => (next ? undefined : onClose())}
      title={t(
        kind === 'invite'
          ? 'com_tenant_settings_people_link_title_invite'
          : 'com_tenant_settings_people_link_title_reset',
      )}
      stepTitle={email}
      step={0}
      steps={1}
      footer={
        made ? (
          <Button type="button" className={SAVE} onClick={onClose}>
            {t('com_ui_done')}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
              {t('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              className={SAVE}
              loading={make.isLoading}
              onClick={() => make.mutate({ email, kind })}
            >
              {t('com_tenant_settings_people_link_make')}
            </Button>
          </>
        )
      }
    >
      {made ? (
        <LinkPanel made={made} language={language} />
      ) : (
        <>
          <p className="text-sm">{ask}</p>
          <p className="text-text-secondary text-sm">
            {t('com_tenant_settings_people_link_ask_replace')}
          </p>
          {make.error ? (
            <Callout tone="error" role="alert">
              {t(linkProblemKey(make.error))}
            </Callout>
          ) : null}
        </>
      )}
    </StepDialog>
  );
}
