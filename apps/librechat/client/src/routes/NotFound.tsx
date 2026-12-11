/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * An address the head does not know (LOR-1060): a calm page inside the shared page frame, so the sidebar stays, with one
 * sentence and one way back to the chat. No stack, no log: nothing broke.
 */
import { Link } from 'react-router-dom';
import { Button } from '@librechat/client';
import { MarkGlyph } from '~/components/Loading/Loading';
import PageShell from '~/components/PageShell/PageShell';
import { useDocumentTitle, useLocalize } from '~/hooks';

export default function NotFound() {
  const localize = useLocalize();
  const title = localize('com_error_not_found_title');
  useDocumentTitle(title);
  return (
    <PageShell title={title} titleTestId="not-found-title">
      <div
        data-testid="not-found"
        className="flex flex-1 flex-col items-center justify-center gap-5 py-10 text-center"
      >
        <MarkGlyph still className="text-text-tertiary size-10" />
        <p className="text-text-secondary max-w-sm text-sm">
          {localize('com_error_not_found_body')}
        </p>
        <Button asChild variant="default">
          <Link to="/c/new" data-testid="not-found-action">
            {localize('com_error_back_to_chat')}
          </Link>
        </Button>
      </div>
    </PageShell>
  );
}
