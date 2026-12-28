import { useCallback, useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useNavigate, useOutletContext } from 'react-router-dom';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { Alert, Button, Input, SecretInput } from '@librechat/client';
import type { TLoginLayoutContext } from '~/common';
import { useLocalize } from '~/hooks';
import TeamInvite, { baseHref, InviteEnded } from './TeamInvite';
import type { TeamLink } from './TeamInvite';
import JoinInvite from './JoinInvite';
import useLang from '~/hooks/useLang';
import { formatDay } from '~/utils/format';

/**
 * TENANT-ONLY (`docs/administer/multi-user.md`, "Adding a person with a link"). The page behind an invite or reset link an administrator made:
 * `/invite#<token>`. The token is in the fragment, so it never reaches a server, a proxy or a referrer; the page reads it, asks
 * the head who the link is for, and posts the token with the password in a body. One page for both: an invite makes the account
 * (and signs the person in, landing them in the app), a reset changes the password and sends them to sign in. Under Google
 * sign-in there is no password: the page says who to sign in as and goes to Google. A guest's link (`docs/administer/multi-user.md`, "Guests") is the third kind: the person is from
 * outside the installation, so there is no company sign-in for them whatever the installation uses: the page sets the password of the account the invitation made, says when
 * it ends, and lands them on the guest page. A team's invitation is the fourth, and has a page of its own (`TeamInvite`).
 */

type Seen = {
  kind: 'invite' | 'reset' | 'guest' | 'verify';
  email: string;
  role: string | null;
  passwords: boolean;
  /** For a guest: the day it stops working. */
  guestUntil?: string;
  /** For an invite: the address holds a person account, whether its access was ended, and what it is joining. */
  hasAccount?: boolean;
  ended?: boolean;
  team?: string;
};
type Phase =
  | { name: 'checking' }
  | { name: 'invalid' }
  /** A team's invitation that ran out, was cancelled, or whose team closed. */
  | { name: 'ended' }
  | { name: 'team'; link: TeamLink }
  | { name: 'ready'; link: Seen }
  | { name: 'reset-done' }
  | { name: 'confirmed' };
type Form = { name: string; password: string; confirm_password: string };

/** A full page load (the app reads the session cookie the head just set, and Google's sign-in is another site); a seam a test replaces. */
export const navigation = { go: (to: string) => window.location.assign(to) };

const SUBMIT_KEYS = {
  invite: 'com_tenant_invite_submit_invite',
  reset: 'com_tenant_invite_submit_reset',
  guest: 'com_tenant_invite_submit_guest',
} as const;

const url = (path: string) => `${apiBaseUrl()}/api/tenant/invites${path}`;
const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

const authInputClassName =
  'webkit-dark-styles transition-color peer h-auto w-full rounded-2xl border border-border-light bg-surface-primary px-3.5 pb-2.5 pr-12 pt-3 text-text-primary duration-200 hover:border-border-light focus:border-accent-primary focus:outline-none focus-visible:border-accent-primary';
const authLabelClassName =
  'absolute start-3 top-1.5 z-10 origin-[0] -translate-y-4 scale-75 transform bg-surface-primary px-2 text-sm text-text-secondary-alt duration-200 peer-placeholder-shown:top-1/2 peer-placeholder-shown:-translate-y-1/2 peer-placeholder-shown:scale-100 peer-focus:top-1.5 peer-focus:-translate-y-4 peer-focus:scale-75 peer-focus:px-2 peer-focus:text-accent-primary rtl:peer-focus:left-auto rtl:peer-focus:translate-x-1/4';
const authSecretButtonClassName =
  'size-9 rounded-xl text-text-secondary-alt hover:bg-transparent hover:text-text-primary';

export default function AcceptInvite() {
  const localize = useLocalize();
  const lang = useLang();
  const navigate = useNavigate();
  const { setError, setHeaderText, setHeaderValues, startupConfig } =
    useOutletContext<TLoginLayoutContext>();
  const [phase, setPhase] = useState<Phase>({ name: 'checking' });
  const [busy, setBusy] = useState(false);
  const token = window.location.hash.replace(/^#/, '');
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm<Form>();
  const password = watch('password');
  const minLength = startupConfig?.minPasswordLength || 8;

  useEffect(() => {
    let live = true;
    if (token === '') {
      setPhase({ name: 'invalid' });
      return undefined;
    }
    request
      .post(url('/inspect'), { token })
      .then((link: Seen | TeamLink) => {
        if (!live) return;
        setPhase(link.kind === 'team' ? { name: 'team', link } : { name: 'ready', link });
      })
      .catch((error: unknown) => {
        if (!live) return;
        if (statusOf(error) === 410) {
          setPhase({ name: 'ended' });
        } else if (statusOf(error) === 404) {
          setPhase({ name: 'invalid' });
        } else {
          setPhase({ name: 'invalid' });
          setError('com_tenant_invite_error_failed');
        }
      });
    return () => {
      live = false;
    };
  }, [token, setError]);

  useEffect(() => {
    if (phase.name === 'invalid') {
      setHeaderText('com_tenant_invite_header_invalid');
    } else if (phase.name === 'team' || phase.name === 'ended') {
      setHeaderText('com_teams_link_header');
    } else if (phase.name === 'ready') {
      const { kind, passwords } = phase.link;
      if (kind === 'verify') {
        setHeaderText('com_tenant_invite_header_verify');
      } else if (!passwords) {
        setHeaderText('com_tenant_invite_header_google');
      } else if (phase.link.hasAccount) {
        setHeaderValues({ team: phase.link.team ?? '' });
        setHeaderText('com_tenant_invite_header_join');
      } else {
        if (kind === 'guest') {
          setHeaderText('com_tenant_invite_header_guest');
        } else {
          setHeaderText(
            kind === 'reset' ? 'com_tenant_invite_header_reset' : 'com_tenant_invite_header',
          );
        }
      }
    } else if (phase.name === 'reset-done') {
      setHeaderText('com_auth_reset_password_success');
    } else if (phase.name === 'confirmed') {
      setHeaderText('com_tenant_invite_header_verified');
    }
  }, [phase, setHeaderText, setHeaderValues]);

  /** Confirming an address sets nothing but the fact that mail reaches it. */
  const confirm = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await request.post(url('/redeem'), { token });
      setPhase({ name: 'confirmed' });
    } catch (error) {
      if (statusOf(error) === 404) {
        setPhase({ name: 'invalid' });
      } else {
        setError('com_tenant_invite_error_failed');
      }
    } finally {
      setBusy(false);
    }
  }, [token, setError]);

  const submit = useCallback(
    async (data: Form) => {
      if (phase.name !== 'ready') return;
      setBusy(true);
      setError(null);
      try {
        const result: { kind: string; signedIn: boolean } = await request.post(url('/redeem'), {
          token,
          password: data.password,
          name: data.name,
        });
        if (result.kind === 'reset') {
          setPhase({ name: 'reset-done' });
        } else if (result.signedIn) {
          navigation.go(`${baseHref()}${result.kind === 'guest' ? 'guest' : 'c/new'}`);
        } else {
          navigate(result.kind === 'guest' ? '/login/guest' : '/login');
        }
      } catch (error) {
        setError(
          statusOf(error) === 404
            ? 'com_tenant_invite_error_gone'
            : 'com_tenant_invite_error_failed',
        );
        if (statusOf(error) === 404) setPhase({ name: 'invalid' });
      } finally {
        setBusy(false);
      }
    },
    [phase, token, setError, navigate],
  );

  if (phase.name === 'checking') {
    return (
      <p role="status" className="text-text-secondary mt-6 text-center text-sm">
        {localize('com_tenant_invite_checking')}
      </p>
    );
  }

  if (phase.name === 'invalid') {
    return (
      <Alert variant="error" icon={false} className="mt-6 px-6 py-4 shadow-sm">
        <p role="alert">{localize('com_tenant_invite_invalid')}</p>
      </Alert>
    );
  }

  if (phase.name === 'ended') {
    return <InviteEnded onGo={() => navigation.go(baseHref())} />;
  }

  if (phase.name === 'team') {
    return (
      <TeamInvite
        link={phase.link}
        token={token}
        minPasswordLength={minLength}
        go={(to) => navigation.go(to)}
        onEnded={() => setPhase({ name: 'ended' })}
        onInvalid={() => setPhase({ name: 'invalid' })}
      />
    );
  }

  if (phase.name === 'confirmed') {
    return (
      <Alert variant="success" icon={false} className="mt-6">
        <div className="flex flex-col space-y-4">
          <p>{localize('com_tenant_invite_verified')}</p>
          <Button onClick={() => navigate('/login')} variant="submit">
            {localize('com_auth_sign_in')}
          </Button>
        </div>
      </Alert>
    );
  }

  if (phase.name === 'reset-done') {
    return (
      <Alert variant="success" icon={false} className="mt-6 px-6 py-4 shadow-sm">
        <div className="flex flex-col space-y-4">
          <p>{localize('com_tenant_invite_reset_done')}</p>
          <Button onClick={() => navigate('/login')} variant="submit">
            {localize('com_auth_sign_in')}
          </Button>
        </div>
      </Alert>
    );
  }

  const { kind, email, role, passwords, guestUntil } = phase.link;

  if (kind === 'verify') {
    return (
      <div className="mt-6 flex flex-col gap-4">
        <p className="text-text-secondary text-center text-sm break-words">
          {localize('com_tenant_invite_intro_verify', { email })}
        </p>
        <Button
          type="button"
          variant="submit"
          loading={busy}
          className="h-12 w-full"
          onClick={confirm}
        >
          {localize('com_tenant_invite_submit_verify')}
        </Button>
      </div>
    );
  }

  if (passwords && phase.link.hasAccount) {
    return (
      <JoinInvite
        link={phase.link}
        token={token}
        go={(to) => navigation.go(to)}
        onInvalid={() => setPhase({ name: 'invalid' })}
      />
    );
  }

  if (!passwords) {
    return (
      <div className="mt-6 flex flex-col gap-4">
        <p className="text-text-secondary text-center text-sm">
          {localize('com_tenant_invite_intro_google', { email, role: role ?? '' })}
        </p>
        <Button
          type="button"
          variant="submit"
          className="h-12 w-full rounded-2xl"
          onClick={() => navigation.go(`${apiBaseUrl()}/oauth/openid`)}
        >
          {localize('com_tenant_invite_google')}
        </Button>
      </div>
    );
  }

  let intro: string;
  if (kind === 'guest') {
    intro = localize('com_tenant_invite_intro_guest', {
      email,
      date: guestUntil != null ? formatDay(guestUntil, lang) : '',
    });
  } else if (kind === 'reset') {
    intro = localize('com_tenant_invite_intro_reset', { email });
  } else if (role) {
    intro = localize('com_tenant_invite_intro_invite', { email, role });
  } else {
    intro = localize('com_tenant_invite_intro_invite_norole', { email });
  }

  return (
    <form
      className="mt-6"
      aria-label={intro}
      method="POST"
      noValidate
      onSubmit={handleSubmit(submit)}
    >
      <p className="text-text-secondary mb-4 text-center text-sm">{intro}</p>
      {kind === 'invite' ? (
        <div className="mb-2">
          <div className="relative">
            <Input
              id="name"
              type="text"
              autoComplete="name"
              aria-label={localize('com_tenant_invite_name')}
              {...register('name', {
                validate: (value) =>
                  value.trim() === '' ||
                  value.trim().length >= 3 ||
                  localize('com_auth_name_min_length'),
                maxLength: { value: 80, message: localize('com_auth_name_max_length') },
              })}
              aria-invalid={!!errors.name}
              className={authInputClassName}
              placeholder=" "
            />
            <label htmlFor="name" className={authLabelClassName}>
              {localize('com_tenant_invite_name')}
            </label>
          </div>
          {errors.name && (
            <span role="alert" className="text-text-destructive mt-1 text-sm">
              {errors.name.message}
            </span>
          )}
        </div>
      ) : null}
      <div className="mb-2">
        <div className="relative">
          <SecretInput
            id="password"
            autoComplete="new-password"
            aria-label={localize('com_auth_password')}
            {...register('password', {
              required: localize('com_auth_password_required'),
              minLength: { value: minLength, message: localize('com_auth_password_min_length') },
              maxLength: { value: 128, message: localize('com_auth_password_max_length') },
            })}
            aria-invalid={!!errors.password}
            className={authInputClassName}
            placeholder=" "
            label={localize('com_auth_password')}
            labelClassName={authLabelClassName}
            controlsClassName="right-2"
            buttonClassName={authSecretButtonClassName}
          />
        </div>
        {errors.password && (
          <span role="alert" className="text-text-destructive mt-1 text-sm">
            {errors.password.message}
          </span>
        )}
      </div>
      <div className="mb-2">
        <div className="relative">
          <SecretInput
            id="confirm_password"
            autoComplete="new-password"
            aria-label={localize('com_auth_password_confirm')}
            {...register('confirm_password', {
              validate: (value) => value === password || localize('com_auth_password_not_match'),
            })}
            aria-invalid={!!errors.confirm_password}
            className={authInputClassName}
            placeholder=" "
            label={localize('com_auth_password_confirm')}
            labelClassName={authLabelClassName}
            controlsClassName="right-2"
            buttonClassName={authSecretButtonClassName}
          />
        </div>
        {errors.confirm_password && (
          <span role="alert" className="text-text-destructive mt-1 text-sm">
            {errors.confirm_password.message}
          </span>
        )}
      </div>
      <div className="mt-6">
        <Button type="submit" loading={busy} variant="submit" className="h-12 w-full rounded-2xl">
          {localize(SUBMIT_KEYS[kind])}
        </Button>
      </div>
    </form>
  );
}
