import { useLocation, useParams, Navigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import PromptForm from '../forms/PromptForm';
import PromptsPage from './PromptsPage';
import { useHasAccess } from '~/hooks';

/**
 * The routes of the Prompt page: the list with the open prompt in its side panel (`/prompts`, `/prompts/:promptId`, on the shared frame), and the
 * editor (`/prompts/:promptId/edit`), which keeps the whole width for the text and its versions.
 */
export default function InlinePromptsView() {
  const { promptId } = useParams();
  const { pathname } = useLocation();

  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });

  if (!hasAccess) {
    return <Navigate to="/c/new" replace />;
  }

  if (promptId && pathname.endsWith('/edit')) {
    return (
      <div className="bg-surface-primary-alt flex h-full w-full flex-col overflow-y-auto">
        <PromptForm promptId={promptId} />
      </div>
    );
  }

  return <PromptsPage />;
}
