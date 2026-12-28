import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Input,
  Label,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  Spinner,
} from '@librechat/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { FormEvent } from 'react';
import type { TranslationKeys } from '~/hooks';
import { isBackupCode } from '~/components/Auth/BackupCodeInput';
import { formatSize, formatWhen } from '~/utils/format';
import { useLocalize } from '~/hooks';
import ActionRow from '../ActionRow';

/** A person's own export (`docs/administer/multi-user.md`, "A person's own export"): where the server says theirs stands. */
export type DataExportStatus =
  | { available: false }
  | {
      available: true;
      state: 'none' | 'queued' | 'preparing' | 'ready' | 'failed' | 'expired';
      expiresAt?: string;
      bytes?: number;
      skipped?: number;
      /** Of one that failed: the part that stopped it, and how. */
      failure?: { part: string; code: 'cut' | 'silent' | 'space' | 'large' | 'error' };
      /** While another may not be asked for yet, when it may. */
      next?: string;
      proof: 'password' | 'recent';
      twoFactor: boolean;
    };

const URL = () => `${apiBaseUrl()}/api/user/export`;
const KEY = ['data-export'];

const PROBLEMS: Record<string, TranslationKeys> = {
  password: 'com_export_error_password',
  second_factor: 'com_export_error_code',
  sign_in_again: 'com_export_sign_in_again',
};

function problemKey(error: unknown): TranslationKeys {
  const response = (error as { response?: { status?: number; data?: { code?: string } } } | null)
    ?.response;
  if (response?.status === 429) {
    return 'com_export_error_limit';
  }
  return PROBLEMS[response?.data?.code ?? ''] ?? 'com_export_error_failed';
}

/** Asks for a fresh proof of who they are, then sends the browser to the one-time address of the archive. */
function DownloadDialog({
  status,
  onClose,
}: {
  status: Extract<DataExportStatus, { available: true }>;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const { mutate, isLoading, error } = useMutation<{ url: string }, unknown, object>(
    (body) => request.post(`${URL()}/ticket`, body),
    {
      onSuccess: ({ url }) => {
        window.location.assign(`${apiBaseUrl()}${url}`);
        onClose();
      },
    },
  );
  const needsPassword = status.proof === 'password';
  const entered = code.trim();
  const ready = (!needsPassword || password !== '') && (!status.twoFactor || entered !== '');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) {
      return;
    }
    let factor = {};
    if (status.twoFactor) {
      factor = isBackupCode(entered) ? { backupCode: entered } : { token: entered };
    }
    mutate({ ...(needsPassword ? { password } : {}), ...factor });
  };

  return (
    <OGDialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <OGDialogContent className="max-h-[90dvh] w-11/12 max-w-md overflow-y-auto">
        <OGDialogHeader>
          <OGDialogTitle className="text-lg leading-6 font-medium">
            {localize('com_export_confirm_title')}
          </OGDialogTitle>
        </OGDialogHeader>
        <form className="space-y-4 text-sm" onSubmit={submit}>
          <p className="text-text-secondary">
            {localize(needsPassword ? 'com_export_confirm_help' : 'com_export_confirm_recent')}
          </p>
          {needsPassword ? (
            <div>
              <Label className="mb-1 text-sm font-medium" htmlFor="data-export-password">
                {localize('com_export_password')}
              </Label>
              <Input
                id="data-export-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
          ) : null}
          {status.twoFactor ? (
            <div>
              <Label className="mb-1 text-sm font-medium" htmlFor="data-export-code">
                {localize('com_export_code')}
              </Label>
              <Input
                id="data-export-code"
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />
            </div>
          ) : null}
          {error != null ? (
            <p role="alert" className="text-status-error">
              {localize(problemKey(error))}
            </p>
          ) : null}
          <Button type="submit" className="min-h-11 w-full" disabled={!ready || isLoading}>
            {isLoading ? <Spinner className="icon-sm" /> : localize('com_export_download')}
          </Button>
        </form>
      </OGDialogContent>
    </OGDialog>
  );
}

/** The one row of the export: asked for, being prepared, waiting to be downloaded, failed or expired. */
export default function DataExport() {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const { data: status } = useQuery<DataExportStatus>(
    KEY,
    () => request.get<DataExportStatus>(URL()),
    {
      retry: false,
      /** A preparation goes on by itself on the server. */
      refetchInterval: (data) =>
        data?.available && (data.state === 'queued' || data.state === 'preparing') ? 3000 : false,
    },
  );
  const {
    mutate: ask,
    isLoading: asking,
    error,
  } = useMutation<DataExportStatus, unknown, void>(() => request.post(URL(), {}), {
    onSuccess: (data) => queryClient.setQueryData(KEY, data),
    onError: () => void queryClient.invalidateQueries(KEY),
  });

  if (!status?.available) {
    return null;
  }
  const { state, next } = status;
  const preparing = asking || state === 'queued' || state === 'preparing';
  let help = localize('com_export_help');
  if (preparing) {
    help = localize('com_export_preparing_help');
  } else if (state === 'ready') {
    help = localize('com_export_ready', {
      date: formatWhen(status.expiresAt, i18n.language),
      size: formatSize(status.bytes ?? 0, i18n.language),
    });
    if (status.skipped) {
      help = `${help} ${localize('com_export_skipped', { number: status.skipped })}`;
    }
  } else if (state === 'failed') {
    const { failure } = status;
    help = failure
      ? localize('com_export_failed_part', {
          part: localize(`com_erase_store_${failure.part}` as TranslationKeys),
          reason: localize(`com_export_reason_${failure.code}`),
        })
      : localize('com_export_failed');
  } else if (state === 'expired') {
    help = localize('com_export_expired');
  }
  if (next && !preparing) {
    help = `${help} ${localize('com_export_next', { date: formatWhen(next, i18n.language) })}`;
  }
  if (error != null) {
    help = localize(problemKey(error));
  }

  let action = (
    <Button
      variant="outline"
      className="min-h-11"
      aria-describedby="data-export-help"
      disabled={Boolean(next)}
      onClick={() => ask()}
    >
      {localize(state === 'failed' ? 'com_export_retry' : 'com_export_prepare')}
    </Button>
  );
  if (preparing) {
    action = (
      <Button variant="outline" className="min-h-11" disabled>
        <Spinner className="icon-sm mr-2" />
        {localize('com_export_preparing')}
      </Button>
    );
  } else if (state === 'ready') {
    action = (
      <Button
        variant="outline"
        className="min-h-11"
        aria-describedby="data-export-help"
        onClick={() => setConfirming(true)}
      >
        {localize('com_export_download')}
      </Button>
    );
  }

  return (
    <>
      <ActionRow id="data-export" title={localize('com_export_title')} help={help}>
        {action}
      </ActionRow>
      {confirming ? <DownloadDialog status={status} onClose={() => setConfirming(false)} /> : null}
    </>
  );
}
