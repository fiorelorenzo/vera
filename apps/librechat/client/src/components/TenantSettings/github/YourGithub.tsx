import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleAlert, CircleCheck, CircleDashed } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatWhen } from '~/utils';
import { Callout, DANGER, SAVE, StepDialog, card } from '../ui';
import { problemText } from '../useTenantSettings';
import { useDisconnectGithub } from '../useGithub';
import type { GithubAnswer, MeState, ReturnTo } from '../useGithub';
import { useConnectAction } from './useConnectAction';

const STATE: Record<MeState, { icon: LucideIcon; tone: string }> = {
  ok: { icon: CircleCheck, tone: 'text-status-success' },
  not_connected: { icon: CircleDashed, tone: 'text-text-secondary' },
  expired: { icon: CircleAlert, tone: 'text-status-warning' },
};

/**
 * The signed-in person's own connection to the installation's GitHub app: who they are connected as, or that they are not, or that GitHub
 * stopped accepting it and they have to connect again. State is an icon and words. Connecting sends them to GitHub and back
 * (`returnTo` says where: the Repositories tab of their own Connections page, or of the administrator's Connections area); disconnecting asks once. Nothing else of GitHub is shown.
 */
export function YourGithub({ answer, returnTo }: { answer: GithubAnswer; returnTo: ReturnTo }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [disconnecting, setDisconnecting] = useState(false);
  const { connect, busy, error, unusable } = useConnectAction(returnTo);
  const me = answer.me;
  const shown = STATE[me.state];
  const Icon = shown.icon;
  const headline = (() => {
    if (me.state === 'ok') {
      return me.login
        ? localize('com_tenant_github_me_connected_as', { login: me.login })
        : localize('com_tenant_github_me_connected');
    }
    return localize(
      me.state === 'expired' ? 'com_tenant_github_me_expired' : 'com_tenant_github_me_none',
    );
  })();
  const detail = (() => {
    if (me.state === 'ok') {
      return me.connectedAt
        ? localize('com_tenant_github_me_since', {
            when: formatWhen(me.connectedAt, i18n.language),
          })
        : localize('com_tenant_github_me_ok_what');
    }
    return localize(
      me.state === 'expired'
        ? 'com_tenant_github_me_expired_what'
        : 'com_tenant_github_me_none_what',
    );
  })();
  let connectLabel: TranslationKeys = 'com_tenant_github_me_connect';
  if (busy) connectLabel = 'com_tenant_github_going';
  else if (me.state === 'expired') connectLabel = 'com_tenant_github_me_reconnect';

  return (
    <div className={cn(card, 'py-3')} data-testid="your-github" data-state={me.state}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_16rem]">
          <p className={cn('flex items-center gap-1.5 text-sm font-medium', shown.tone)}>
            <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>{headline}</span>
          </p>
          <p className="text-text-secondary mt-0.5 text-xs break-words">{detail}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {me.state === 'ok' ? (
            <Button
              type="button"
              variant="outline"
              className={DANGER}
              onClick={() => setDisconnecting(true)}
            >
              {localize('com_tenant_github_me_disconnect')}
            </Button>
          ) : (
            <Button type="button" className={SAVE} loading={busy} onClick={connect}>
              {localize(connectLabel)}
            </Button>
          )}
        </div>
      </div>
      {error || unusable ? (
        <div className="py-2">
          <Callout tone="error" icon>
            {(error ? problemText(error) : '') || localize('com_tenant_settings_error')}
          </Callout>
        </div>
      ) : null}
      {disconnecting ? <DisconnectDialog onClose={() => setDisconnecting(false)} /> : null}
    </div>
  );
}

/** Disconnecting, one confirmation, one `DELETE`: the person's token is deleted here and nothing changes on GitHub. */
function DisconnectDialog({ onClose }: { onClose: () => void }) {
  const localize = useLocalize();
  const disconnect = useDisconnectGithub();
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_tenant_github_me_disconnect_heading')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={DANGER}
            loading={disconnect.isLoading}
            onClick={() => disconnect.mutate(undefined, { onSuccess: onClose })}
          >
            {localize('com_tenant_github_me_disconnect_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-sm">{localize('com_tenant_github_me_disconnect_what')}</p>
      {disconnect.error ? (
        <Callout tone="error">
          {problemText(disconnect.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
