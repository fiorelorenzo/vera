/**
 * TENANT-ONLY. A team invitation's page (`/invite#<token>`, the team kind). Somebody new chooses a name and a password for the
 * invited address; somebody who has an account signs in and answers from the app, and is never asked for a password here;
 * under company sign-in there is no form. A session signed in as another address is told so first.
 */
import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { apiBaseUrl, request, setTokenHeader } from 'librechat-data-provider';
import { Button, Input, SecretInput } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import type { InvitedRole } from '~/data-provider/Teams';
import { TeamSees } from '~/components/Teams/TeamInvitations';
import { endSessionClientState } from '~/hooks/AuthContext';
import { useLogoutUserMutation } from '~/data-provider';
import TeamMark from '~/components/Teams/TeamMark';
import { invitedRoleNames } from '~/components/Teams/model';
import { useLocalize } from '~/hooks';

export type TeamLink = {
  kind: 'team';
  email: string;
  teamName: string;
  fromName: string | null;
  /** How many people are in the team, and the roles one would join with. */
  people: number;
  roles: InvitedRole[];
  hasAccount: boolean;
  /** The address holds a guest account, which the link would make a person's. */
  guest?: boolean;
  passwords: boolean;
  expiresAt: string;
};

type Form = { name: string; password: string };
/** Whose session this browser holds: not yet known, nobody's, or an address with its bearer. */
type Session = undefined | null | { email: string; token: string };

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;
const codeOf = (error: unknown): string | undefined =>
  (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;

const inputClass = 'w-full min-h-11';

/** Where the app is served from. */
export const baseHref = (): string => document.querySelector('base')?.getAttribute('href') || '/';

/** The invitation is over: the same words whether it ran out, was cancelled or its team closed. */
export function InviteEnded({ onGo }: { onGo: () => void }) {
  const localize = useLocalize();
  return (
    <div className="mt-6 flex flex-col items-center gap-4 text-center">
      <h2 className="text-text-primary text-lg font-semibold">
        {localize('com_teams_link_ended_title')}
      </h2>
      <p role="alert" className="text-text-secondary text-sm">
        {localize('com_teams_link_ended')}
      </p>
      <Button type="button" variant="outline" className="min-h-11" onClick={onGo}>
        {localize('com_teams_link_go')}
      </Button>
    </div>
  );
}

export default function TeamInvite({
  link,
  token,
  minPasswordLength,
  go,
  onEnded,
  onInvalid,
}: {
  link: TeamLink;
  token: string;
  minPasswordLength: number;
  /** A full page load (the app reads the session cookie the head just set). */
  go: (to: string) => void;
  onEnded: () => void;
  onInvalid: () => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [session, setSession] = useState<Session>(undefined);
  const [hasAccount, setHasAccount] = useState(link.hasAccount);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<TranslationKeys | null>(null);
  const logout = useLogoutUserMutation();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<Form>();
  const invited = link.email.toLowerCase();
  /* Where to go, read by the effect below without running it again. */
  const goRef = useRef(go);
  goRef.current = go;

  useEffect(() => {
    let live = true;
    /* This page is outside the app, so it asks who is signed in the way the app does when it opens. */
    request
      .refreshToken()
      .then((answer: { token?: string; user?: { email?: string } } | undefined) => {
        if (!live) return;
        const email = answer?.user?.email;
        if (!answer?.token || !email) {
          setSession(null);
        } else if (email.toLowerCase() === invited && link.guest) {
          /* The invited guest stays: the form below is what makes their account a person's. */
          setSession(null);
        } else if (email.toLowerCase() === invited) {
          /* Signed in as who was invited: the invitation waits in the app. */
          goRef.current(`${baseHref()}c/new`);
        } else {
          setSession({ email, token: answer.token });
        }
      })
      .catch(() => live && setSession(null));
    return () => {
      live = false;
    };
  }, [invited, link.guest]);

  /* The app's own sign-out and its cleanup, so nothing of the account that leaves is left for the one that joins. */
  const signOut = () => {
    if (!session) return;
    setFailure(null);
    setTokenHeader(session.token);
    logout.mutate(undefined, {
      onSuccess: ({ redirect }) => {
        endSessionClientState();
        setTokenHeader(undefined);
        if (redirect) {
          /* The company's sign-out page: without it the next sign-in would be the same account again. */
          go(redirect);
          return;
        }
        setSession(null);
      },
      onError: () => {
        endSessionClientState();
        setFailure('com_tenant_invite_error_failed');
      },
    });
  };

  const submit = async (data: Form) => {
    setBusy(true);
    setFailure(null);
    try {
      const result: { signedIn: boolean } = await request.post(
        `${apiBaseUrl()}/api/tenant/invites/redeem`,
        { token, name: data.name.trim(), password: data.password },
      );
      if (result.signedIn) {
        go(`${baseHref()}c/new`);
      } else {
        navigate('/login');
      }
    } catch (error) {
      if (statusOf(error) === 410 || codeOf(error) === 'ended') {
        onEnded();
      } else if (statusOf(error) === 404) {
        onInvalid();
      } else if (codeOf(error) === 'ask_installation') {
        setFailure('com_teams_link_ask_installation');
      } else if (codeOf(error) === 'one_team_only') {
        setFailure('com_teams_link_one_team');
      } else if (codeOf(error) === 'sign_in_to_accept') {
        setHasAccount(true);
      } else if (codeOf(error) === 'weak_password') {
        setFailure('com_teams_link_weak_password');
      } else if (codeOf(error) === 'passwords_off') {
        setFailure('com_teams_link_passwords_off');
      } else {
        setFailure('com_tenant_invite_error_failed');
      }
    } finally {
      setBusy(false);
    }
  };

  if (session === undefined) {
    return (
      <p role="status" className="text-text-secondary mt-6 text-center text-sm">
        {localize('com_tenant_invite_checking')}
      </p>
    );
  }

  const error = failure ? (
    <p role="alert" className="text-text-destructive text-center text-sm">
      {localize(failure)}
    </p>
  ) : null;

  if (session) {
    return (
      <div className="mt-6 flex flex-col items-center gap-4 text-center">
        <h2 className="text-text-primary text-lg font-semibold">
          {localize('com_teams_link_wrong_title')}
        </h2>
        <p className="text-text-secondary text-sm [overflow-wrap:anywhere]">
          {localize('com_teams_link_wrong_account', { email: session.email })}
        </p>
        {/* A company sign-out may end on the sign-in page, where somebody with no account has nowhere to go. */}
        {hasAccount ? null : (
          <p className="text-text-secondary text-sm">{localize('com_teams_link_way_back')}</p>
        )}
        {error}
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={logout.isLoading}
          onClick={signOut}
        >
          {localize('com_teams_link_switch')}
        </Button>
      </div>
    );
  }

  const heading = (
    <div className="mb-4 flex flex-col items-center gap-3 text-center">
      <TeamMark name={link.teamName} className="size-14 text-xl" />
      <h2 className="text-text-primary text-lg font-semibold [overflow-wrap:anywhere]">
        {link.fromName
          ? localize('com_teams_invitation_from', { name: link.fromName, team: link.teamName })
          : localize('com_teams_invitation_unnamed', { team: link.teamName })}
      </h2>
      <p className="text-text-secondary text-sm">
        {`${localize('com_teams_people_count', { count: link.people })}. ${localize(
          'com_teams_link_as',
          { role: invitedRoleNames(link.roles, localize) },
        )}`}
      </p>
      {link.guest ? (
        <p role="note" className="text-text-primary text-sm">
          {localize('com_teams_link_guest')}
        </p>
      ) : null}
    </div>
  );

  if (!link.passwords) {
    return (
      <div className="mt-6 flex flex-col gap-3">
        {heading}
        <p className="text-text-secondary text-center text-sm [overflow-wrap:anywhere]">
          {localize('com_teams_link_company', { email: link.email })}
        </p>
        <Button
          type="button"
          variant="submit"
          className="h-12 w-full"
          onClick={() => go(`${apiBaseUrl()}/oauth/openid`)}
        >
          {localize('com_teams_link_company_sign_in')}
        </Button>
      </div>
    );
  }

  if (hasAccount) {
    return (
      <div className="mt-6 flex flex-col gap-3">
        {heading}
        <p className="text-text-secondary text-center text-sm [overflow-wrap:anywhere]">
          {localize('com_teams_link_sign_in', { email: link.email })}
        </p>
        <Button
          type="button"
          variant="submit"
          className="h-12 w-full"
          onClick={() => navigate('/login')}
        >
          {localize('com_auth_sign_in')}
        </Button>
      </div>
    );
  }

  return (
    <form className="mt-6 flex flex-col gap-3" noValidate onSubmit={handleSubmit(submit)}>
      {heading}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="team-invite-email" className="text-text-primary text-sm font-medium">
          {localize('com_teams_link_address')}
        </label>
        <Input
          id="team-invite-email"
          type="email"
          value={link.email}
          readOnly
          className={inputClass}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="team-invite-name" className="text-text-primary text-sm font-medium">
          {localize('com_tenant_invite_name')}
        </label>
        <Input
          id="team-invite-name"
          autoComplete="name"
          className={inputClass}
          aria-invalid={!!errors.name}
          {...register('name', {
            validate: (value) => value.trim().length >= 3 || localize('com_auth_name_min_length'),
            maxLength: { value: 80, message: localize('com_auth_name_max_length') },
          })}
        />
      </div>
      {errors.name ? (
        <span role="alert" className="text-text-destructive text-sm">
          {errors.name.message}
        </span>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="team-invite-password" className="text-text-primary text-sm font-medium">
          {localize('com_auth_password')}
        </label>
        <SecretInput
          id="team-invite-password"
          autoComplete="new-password"
          className={inputClass}
          aria-invalid={!!errors.password}
          {...register('password', {
            required: localize('com_auth_password_required'),
            validate: (value) => value.trim() !== '' || localize('com_auth_password_required'),
            minLength: {
              value: minPasswordLength,
              message: localize('com_auth_password_min_length'),
            },
            maxLength: { value: 128, message: localize('com_auth_password_max_length') },
          })}
        />
      </div>
      {errors.password ? (
        <span role="alert" className="text-text-destructive text-sm">
          {errors.password.message}
        </span>
      ) : null}
      {error}
      <TeamSees />
      <Button type="submit" variant="submit" loading={busy} className="h-12 w-full">
        {localize('com_teams_link_join', { team: link.teamName })}
      </Button>
      <p className="text-text-secondary text-center text-xs">{localize('com_teams_link_then')}</p>
    </form>
  );
}
