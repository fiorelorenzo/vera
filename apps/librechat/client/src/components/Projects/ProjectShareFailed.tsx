/** TENANT-ONLY. A project made to be shared, whose sharing did not happen: it is private until a retry says otherwise. */
import { useEffect, useState } from 'react';
import { Alert, Button } from '@librechat/client';
import { ResourceType } from 'librechat-data-provider';
import {
  useGetResourcePermissionsQuery,
  useUpdateResourcePermissionsMutation,
} from 'librechat-data-provider/react-query';
import { keepShareFailed, readShareFailed } from './firstSteps';
import { useLocalize } from '~/hooks';

export default function ProjectShareFailed({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const [principals, setPrincipals] = useState(() => readShareFailed(projectId));
  const share = useUpdateResourcePermissionsMutation();

  /* Shared since, from the project's own panel: the kept list is old, and sending it would undo what was chosen there. */
  const grants = useGetResourcePermissionsQuery(ResourceType.PROJECT, projectId, {
    enabled: principals != null,
    retry: false,
  });
  const sharedSince = (grants.data?.principals.length ?? 0) > 0 || grants.data?.public === true;
  useEffect(() => {
    if (sharedSince) {
      keepShareFailed(projectId, null);
      setPrincipals(null);
    }
  }, [sharedSince, projectId]);

  if (!principals || sharedSince || grants.isLoading) {
    return null;
  }

  const retry = () =>
    share.mutate(
      {
        resourceType: ResourceType.PROJECT,
        resourceId: projectId,
        data: { updated: principals, removed: [] },
      },
      {
        onSuccess: () => {
          keepShareFailed(projectId, null);
          setPrincipals(null);
        },
      },
    );

  return (
    <Alert
      variant="error"
      icon={false}
      role="alert"
      className="flex flex-wrap items-center justify-between"
    >
      <span className="me-2 min-w-0">{localize('com_ui_project_share_failed')}</span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-md:min-h-11"
        loading={share.isLoading}
        disabled={share.isLoading}
        onClick={retry}
      >
        {localize('com_ui_retry')}
      </Button>
    </Alert>
  );
}
