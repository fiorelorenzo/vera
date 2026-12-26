import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Spinner } from '@librechat/client';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { OutsideRequest } from '~/components/Outside/types';
import ConsentScreen, { Page, Title } from '~/components/Outside/ConsentScreen';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import { DEFAULT_APP_TITLE } from '~/utils';

/** TENANT-ONLY. `/oauth/interaction/:uid`: where an app that asks to come in sends the person (docs/develop/outside-doors.md). */

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

function Notice({
  title,
  text,
  children,
}: {
  title: string;
  text: string;
  children?: React.ReactNode;
}) {
  return (
    <Page labelledBy="outside-title">
      <Title>{title}</Title>
      <Alert variant="neutral" className="mt-4">
        <p role="alert">{text}</p>
      </Alert>
      {children}
    </Page>
  );
}

function Request({ uid }: { uid: string }) {
  const localize = useLocalize();
  const { isAuthenticated, logout } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const url = `${apiBaseUrl()}/oauth/interaction/${encodeURIComponent(uid)}`;
  const query = useQuery(
    ['outsideRequest', uid],
    () => request.get<OutsideRequest>(`${url}/details`),
    { enabled: isAuthenticated, retry: false, refetchOnWindowFocus: false },
  );

  const decide = async (answer: { accept: boolean; days?: number; confirmed?: boolean }) => {
    setBusy(true);
    setFailed(false);
    try {
      const { redirect }: { redirect: string } = await request.post(`${url}/decision`, {
        ...answer,
        person: query.data?.person.id,
        app: query.data?.app.name,
      });
      window.location.assign(redirect);
    } catch (error) {
      setBusy(false);
      setFailed(true);
      /* Expired or replaced, or the person or the app is not the one shown: ask again what is pending, for whom and from whom. */
      if (statusOf(error) === 404 || statusOf(error) === 409) {
        await query.refetch();
      }
    }
  };

  if (query.isError) {
    const status = statusOf(query.error);
    if (status === 404) {
      return (
        <Notice
          title={localize('com_outside_expired_title')}
          text={localize('com_outside_expired')}
        />
      );
    }
    if (status === 409) {
      return (
        <Notice
          title={localize('com_outside_replaced_title')}
          text={localize('com_outside_replaced')}
        />
      );
    }
    if (status === 403) {
      return (
        <Notice
          title={localize('com_outside_forbidden_title')}
          text={localize('com_outside_forbidden')}
        />
      );
    }
    return (
      <Notice title={localize('com_outside_error_title')} text={localize('com_outside_failed')}>
        <Button
          type="button"
          variant="outline"
          className="mt-4 h-10 w-full"
          onClick={() => void query.refetch()}
        >
          {localize('com_ui_retry')}
        </Button>
      </Notice>
    );
  }

  if (!query.data) {
    return (
      <Page>
        <div role="status" aria-label={localize('com_ui_loading')} className="flex justify-center">
          <Spinner />
        </div>
      </Page>
    );
  }

  return (
    <ConsentScreen
      key={`${query.data.person.id}:${query.data.app.name}`}
      request={query.data}
      product={startupConfig?.appTitle ?? DEFAULT_APP_TITLE}
      busy={busy}
      failed={failed}
      onDecide={decide}
      onSwitch={() =>
        logout(`/login?redirect_to=${encodeURIComponent(`/oauth/interaction/${uid}`)}`)
      }
    />
  );
}

export default function OutsideConsentRoute() {
  const { uid = '' } = useParams();
  /* The server forbids framing this address; a copy of the app's shell that did not come from it must not be answered in a frame either. */
  if (window.self !== window.top) {
    return null;
  }
  return (
    <AuthContextProvider>
      <Request uid={uid} />
    </AuthContextProvider>
  );
}
