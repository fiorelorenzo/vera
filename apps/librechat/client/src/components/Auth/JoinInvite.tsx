/**
 * TENANT-ONLY. The page of an installation invitation whose address already holds a person account (`/invite#<token>`): it takes
 * the account into the installation as it is. No password is asked or set here. A live account accepts signed in as itself, once
 * its made teams are left or handed on. A closed one accepts from the link and then signs in as before; while it is still in a
 * team, accepting only opens it again, so that it can sign in and leave.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiBaseUrl, request, setTokenHeader } from 'librechat-data-provider';
import { Button } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useInviteSession } from './useInviteSession';
import { baseHref } from './TeamInvite';
import { useLocalize } from '~/hooks';

export type JoinLink = { email: string; role: string | null; ended?: boolean; team?: string };
type Team = { id: string; name: string };

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;
const refusalOf = (error: unknown): { code?: string; teams?: Team[] } | undefined =>
  (error as { response?: { data?: { code?: string; teams?: Team[] } } } | null)?.response?.data;

export default function JoinInvite({
  link,
  token,
  go,
  onInvalid,
}: {
  link: JoinLink;
  token: string;
  /** A full page load: the app reads the account again, in its role. */
  go: (to: string) => void;
  onInvalid: () => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<TranslationKeys | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [reopened, setReopened] = useState(false);
  const { session, setSession, signOut, signingOut } = useInviteSession(go, () =>
    setFailure('com_tenant_invite_error_failed'),
  );
  const own = session != null && session.email.toLowerCase() === link.email.toLowerCase();
  const role = link.role ?? '';
  const team = link.team ?? '';

  const accept = async () => {
    setBusy(true);
    setFailure(null);
    try {
      if (!link.ended && session) setTokenHeader(session.token);
      const done: { kind: string } = await request.post(
        `${apiBaseUrl()}/api/tenant/invites/redeem`,
        { token },
      );
      if (done.kind === 'reopened') {
        setReopened(true);
      } else if (link.ended) {
        navigate('/login');
      } else {
        go(`${baseHref()}c/new`);
      }
    } catch (error) {
      if (statusOf(error) === 404) {
        onInvalid();
      } else if (refusalOf(error)?.code === 'sign_in_to_accept') {
        setSession(null);
      } else if (refusalOf(error)?.code === 'leave_teams_first') {
        setTeams(refusalOf(error)?.teams ?? []);
        setFailure('com_tenant_invite_join_teams');
      } else {
        setFailure('com_tenant_invite_error_failed');
      }
    } finally {
      setBusy(false);
    }
  };

  const signIn = (
    <Button
      type="button"
      variant="submit"
      className="h-12 w-full"
      onClick={() => navigate('/login')}
    >
      {localize('com_auth_sign_in')}
    </Button>
  );

  if (reopened) {
    return (
      <div className="mt-6 flex flex-col gap-3">
        <p role="status" className="text-text-secondary text-center text-sm">
          {localize('com_tenant_invite_join_reopened', { team })}
        </p>
        {signIn}
      </div>
    );
  }

  if (!link.ended && session === undefined) {
    return (
      <p role="status" className="text-text-secondary mt-6 text-center text-sm">
        {localize('com_tenant_invite_checking')}
      </p>
    );
  }

  let words: string;
  if (link.ended) {
    words = localize('com_tenant_invite_join_ended', { email: link.email, role });
  } else if (own) {
    words = localize('com_tenant_invite_join_intro', { email: link.email, role });
  } else {
    words = localize('com_tenant_invite_join_sign_in', { email: link.email });
  }

  const joins = link.ended || own;
  let action = (
    <Button type="button" variant="submit" className="h-12 w-full" loading={busy} onClick={accept}>
      {localize('com_tenant_invite_join_submit')}
    </Button>
  );
  if (!joins) {
    action = session ? (
      <Button
        type="button"
        variant="outline"
        className="min-h-11"
        loading={signingOut}
        onClick={signOut}
      >
        {localize('com_teams_link_switch')}
      </Button>
    ) : (
      signIn
    );
  }

  return (
    <div className="mt-6 flex flex-col gap-3">
      {!link.ended && session && !own ? (
        <p className="text-text-secondary text-center text-sm [overflow-wrap:anywhere]">
          {localize('com_teams_link_wrong_account', { email: session.email })}
        </p>
      ) : null}
      <p className="text-text-secondary text-center text-sm [overflow-wrap:anywhere]">{words}</p>
      {joins ? (
        <p className="text-text-primary text-center text-sm [overflow-wrap:anywhere]">
          {localize('com_tenant_invite_join_rights', { team })}
        </p>
      ) : null}
      {failure ? (
        <p role="alert" className="text-text-destructive text-center text-sm">
          {localize(failure)}
        </p>
      ) : null}
      {teams.map((each) => (
        <a
          key={each.id}
          className="text-accent-primary flex min-h-11 items-center justify-center text-sm font-medium [overflow-wrap:anywhere] underline underline-offset-2"
          href={`${baseHref()}teams/${each.id}`}
        >
          {localize('com_tenant_invite_join_open_team', { team: each.name })}
        </a>
      ))}
      {action}
    </div>
  );
}
