/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The public page of a public artifact link that no longer opens (LOR-879). Signed in or not, like a shared conversation: the
 * session is read when there is one, and nobody is sent to the login page.
 */
import { AuthContextProvider } from '~/hooks/AuthContext';
import ArtifactUnavailable from '~/components/PublishedArtifacts/ArtifactUnavailable';

export default function ArtifactUnavailableRoute() {
  return (
    <AuthContextProvider authConfig={{ loginRedirect: '/login', optional: true }}>
      <ArtifactUnavailable />
    </AuthContextProvider>
  );
}
