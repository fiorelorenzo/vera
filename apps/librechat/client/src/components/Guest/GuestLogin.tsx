import { useEffect } from 'react';
import { useOutletContext } from 'react-router-dom';
import type { TLoginLayoutContext } from '~/common';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import LoginForm from '~/components/Auth/LoginForm';
import { getLoginError } from '~/utils';
import { useAuthContext } from '~/hooks/AuthContext';
import { useLocalize } from '~/hooks';

/**
 * TENANT-ONLY (`docs/administer/multi-user.md`, "Guests"). The sign-in page of a guest from outside the installation: the email and password form, shown whatever the
 * installation signs its own people in with. Under company sign-in the login page has no password form, and a guest has no company account; the head's password door
 * stays open for accounts that have a password, which is what a guest is. The same form as the login page, so a passkey the guest made is offered in the same field.
 */
export default function GuestLogin() {
  const localize = useLocalize();
  const { error, setError, login } = useAuthContext();
  const { startupConfig, setHeaderText } = useOutletContext<TLoginLayoutContext>();
  useEffect(() => {
    setHeaderText('com_guest_login_header');
  }, [setHeaderText]);
  return (
    <>
      <p data-testid="guest-login-intro" className="text-text-secondary mb-4 text-center text-sm">
        {localize('com_guest_login_intro')}
      </p>
      {error != null && <ErrorMessage>{localize(getLoginError(error))}</ErrorMessage>}
      {startupConfig != null ? (
        <LoginForm
          onSubmit={login}
          startupConfig={{ ...startupConfig, emailLoginEnabled: true }}
          error={error}
          setError={setError}
        />
      ) : null}
    </>
  );
}
