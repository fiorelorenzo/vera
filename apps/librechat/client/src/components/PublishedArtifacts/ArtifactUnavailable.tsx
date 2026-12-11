/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Where a public artifact link lands when it no longer opens (LOR-879): turned off, deleted, expired, or never right. The route
 * sends a person who followed such a link in a tab here (`api/server/routes/publishedArtifacts.js`, `refusePublic`). The page says
 * the same thing whatever the reason, so it never tells anyone whether an artifact exists. A person signed in to the head also gets
 * the way to their own artifacts, where one that is still open and theirs (or shared with them) is; anyone else gets a quiet way in.
 */
import { Link } from 'react-router-dom';
import { Button } from '@librechat/client';
import { useAuthContext, useDocumentTitle, useLocalize } from '~/hooks';

export default function ArtifactUnavailable() {
  const localize = useLocalize();
  const { isAuthReady, isAuthenticated } = useAuthContext();
  const title = localize('com_artifacts_unavailable_title');
  useDocumentTitle(title);
  return (
    <main className="bg-presentation text-text-primary flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div
        data-testid="artifact-unavailable"
        className="flex w-full max-w-md flex-col items-center gap-6 text-center"
      >
        <img src="assets/logo.svg" alt="" aria-hidden="true" className="h-10 w-auto" />
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="text-text-secondary text-sm">
            {localize('com_artifacts_unavailable_body')}
          </p>
          {isAuthReady && isAuthenticated ? (
            <p data-testid="artifact-unavailable-signed-in" className="text-text-secondary text-sm">
              {localize('com_artifacts_unavailable_signed_in')}
            </p>
          ) : null}
        </div>
        {isAuthReady && isAuthenticated ? (
          <Button asChild variant="outline">
            <Link to="/artifacts" data-testid="artifact-unavailable-list">
              {localize('com_artifacts_unavailable_to_list')}
            </Link>
          </Button>
        ) : null}
        {isAuthReady && !isAuthenticated ? (
          <Link
            to="/login"
            data-testid="artifact-unavailable-sign-in"
            className="text-text-secondary hover:text-text-primary focus-visible:ring-text-primary text-sm underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:outline-none"
          >
            {localize('com_artifacts_unavailable_sign_in')}
          </Link>
        ) : null}
      </div>
    </main>
  );
}
