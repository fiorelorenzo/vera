import React, { useState, useCallback } from 'react';
import { LockIcon, Trash } from 'lucide-react';
import { REGEXP_ONLY_DIGITS } from 'input-otp';
import {
  InputOTPSeparator,
  OGDialogContent,
  OGDialogTrigger,
  OGDialogHeader,
  InputOTPGroup,
  OGDialogTitle,
  InputOTPSlot,
  OGDialog,
  InputOTP,
  Spinner,
  Button,
  Label,
  Input,
} from '@librechat/client';
import type { TDeleteUserRequest } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { ErasureRecord } from '~/components/Erasure/erasure';
import BackupCodeInput, { isBackupCode } from '~/components/Auth/BackupCodeInput';
import { ErasureFacts } from '~/components/Erasure/ErasureFacts';
import { ERASED_FLAG, signedOutFlag, useSelfErasure } from '~/components/Erasure/erasure';
import { useDeleteUserMutation } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import { LocalizeFunction } from '~/common';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import ActionRow from '../ActionRow';

/** Why deleting one's own account is refused here, by the server's reason. */
const REFUSED_HELP: Record<string, TranslationKeys> = {
  owner: 'com_erase_self_owner',
  needs_settings: 'com_erase_self_needs_settings' as TranslationKeys,
};

const DeleteAccount = ({ disabled = false }: { title?: string; disabled?: boolean }) => {
  const localize = useLocalize();
  const { user, logout } = useAuthContext();
  /** In a tenant, deleting an account erases the person everywhere (`docs/administer/multi-user.md`, "Erasing a person"). */
  const erasure = useSelfErasure(!disabled).data;
  const erases = erasure?.erases === true;
  const refused = erasure?.allowed === false;
  let help: TranslationKeys = erases ? 'com_erase_self_help' : 'com_settings_delete_account_help';
  if (refused) {
    help = REFUSED_HELP[erasure?.reason ?? ''] ?? 'com_erase_self_protected';
  }
  const { mutate: deleteUser, isLoading: isDeleting } = useDeleteUserMutation({
    onSuccess: (data) => {
      const record = (data as { erasure?: ErasureRecord } | undefined)?.erasure;
      if (record) {
        sessionStorage.setItem(ERASED_FLAG, signedOutFlag(record));
      }
      logout();
    },
    onError: () => sessionStorage.removeItem(ERASED_FLAG),
  });

  const [isDialogOpen, setDialogOpen] = useState<boolean>(false);
  const [isLocked, setIsLocked] = useState(true);
  const [typed, setTyped] = useState('');
  const [otpToken, setOtpToken] = useState('');
  const [useBackup, setUseBackup] = useState(false);

  const needs2FA = !!user?.twoFactorEnabled;

  const handleDeleteUser = () => {
    if (isLocked) {
      return;
    }

    let payload: TDeleteUserRequest | undefined;
    if (needs2FA && otpToken.trim()) {
      payload = useBackup ? { backupCode: otpToken.trim() } : { token: otpToken.trim() };
    }
    if (erases) {
      payload = { ...payload, confirm: typed };
      /** Ending the access signs every open tab out: the sign-in page says why, whichever request notices first. */
      sessionStorage.setItem(ERASED_FLAG, 'running');
    }

    deleteUser(payload);
  };

  const handleInputChange = useCallback(
    (newEmailInput: string) => {
      const isEmailCorrect =
        newEmailInput.trim().toLowerCase() === user?.email.trim().toLowerCase();
      setIsLocked(!isEmailCorrect);
      setTyped(newEmailInput);
    },
    [user?.email],
  );

  const otpReady = !needs2FA || (useBackup ? isBackupCode(otpToken) : otpToken.length === 6);

  return (
    <>
      <OGDialog open={isDialogOpen} onOpenChange={setDialogOpen}>
        <ActionRow
          id="delete-account"
          title={localize('com_nav_delete_account')}
          help={localize(help)}
        >
          <OGDialogTrigger asChild>
            <Button
              variant="reject"
              className="min-h-11"
              onClick={() => setDialogOpen(true)}
              disabled={disabled || refused}
            >
              {localize('com_settings_delete_account_action')}
            </Button>
          </OGDialogTrigger>
        </ActionRow>
        <OGDialogContent className="max-h-[90dvh] w-11/12 max-w-md overflow-y-auto">
          <OGDialogHeader>
            <OGDialogTitle className="text-lg leading-6 font-medium">
              {localize('com_nav_delete_account_confirm')}
            </OGDialogTitle>
          </OGDialogHeader>
          <div className="text-text-primary mb-8 text-sm">
            <ul className="text-text-warning font-semibold">
              <li>{localize('com_nav_delete_warning')}</li>
              {erases ? null : <li>{localize('com_nav_delete_data_info')}</li>}
            </ul>
            {erases ? (
              <div className="mt-3">
                <ErasureFacts self />
              </div>
            ) : null}
          </div>
          <div className="flex-col items-center justify-center">
            <div className="mb-4">
              {renderInput(
                localize('com_nav_delete_account_email_placeholder'),
                'email-confirm-input',
                user?.email ?? '',
                (e) => handleInputChange(e.target.value),
              )}
            </div>
            {needs2FA && (
              <div className="mb-4 space-y-3">
                <Label className="text-sm font-medium">
                  {localize('com_ui_2fa_verification_required')}
                </Label>
                <div className="flex justify-center">
                  {useBackup ? (
                    <BackupCodeInput value={otpToken} onChange={setOtpToken} />
                  ) : (
                    <InputOTP
                      value={otpToken}
                      onChange={setOtpToken}
                      maxLength={6}
                      pattern={REGEXP_ONLY_DIGITS}
                    >
                      <>
                        <InputOTPGroup>
                          <InputOTPSlot index={0} />
                          <InputOTPSlot index={1} />
                          <InputOTPSlot index={2} />
                        </InputOTPGroup>
                        <InputOTPSeparator />
                        <InputOTPGroup>
                          <InputOTPSlot index={3} />
                          <InputOTPSlot index={4} />
                          <InputOTPSlot index={5} />
                        </InputOTPGroup>
                      </>
                    </InputOTP>
                  )}
                </div>
                <Button
                  type="button"
                  variant="link"
                  onClick={() => {
                    setUseBackup(!useBackup);
                    setOtpToken('');
                  }}
                  size="bare"
                  className="font-normal"
                >
                  {useBackup ? localize('com_ui_use_2fa_code') : localize('com_ui_use_backup_code')}
                </Button>
              </div>
            )}
            {renderDeleteButton(handleDeleteUser, isDeleting, isLocked || !otpReady, localize)}
          </div>
        </OGDialogContent>
      </OGDialog>
    </>
  );
};

const renderInput = (
  label: string,
  id: string,
  value: string,
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void,
) => (
  <div className="mb-4">
    <Label className="mb-1 text-sm font-medium" htmlFor={id}>
      {label}
    </Label>
    <Input id={id} onChange={onChange} placeholder={value} />
  </div>
);

const renderDeleteButton = (
  handleDeleteUser: () => void,
  isDeleting: boolean,
  isLocked: boolean,
  localize: LocalizeFunction,
) => (
  <Button
    variant="destructive"
    className={cn(
      'bg-surface-tertiary text-text-primary hover:bg-surface-tertiary mt-4 w-full gap-0 transition-all duration-200',
      isLocked
        ? 'cursor-not-allowed opacity-30 disabled:opacity-30'
        : 'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover disabled:opacity-100',
    )}
    onClick={handleDeleteUser}
    disabled={isDeleting || isLocked}
  >
    {isDeleting ? (
      <div className="flex h-6 justify-center">
        <Spinner className="icon-sm m-auto" />
      </div>
    ) : (
      <>
        {isLocked ? (
          <>
            <LockIcon className="size-5" aria-hidden="true" />
            <span className="ms-2">{localize('com_ui_locked')}</span>
          </>
        ) : (
          <>
            <Trash className="size-5" aria-hidden="true" />
            <span className="ms-2">{localize('com_nav_delete_account_button')}</span>
          </>
        )}
      </>
    )}
  </Button>
);

export default DeleteAccount;
