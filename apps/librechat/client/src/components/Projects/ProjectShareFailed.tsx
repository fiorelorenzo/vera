/** TENANT-ONLY. A project made to be shared, whose sharing did not happen: it is private until a retry says otherwise. */
import { useState } from 'react';
import { Alert, Button } from '@librechat/client';
import { ResourceType } from 'librechat-data-provider';
import { useUpdateResourcePermissionsMutation } from 'librechat-data-provider/react-query';
import { keepShareFailed, readShareFailed } from './firstSteps';
import { useLocalize } from '~/hooks';

export default function ProjectShareFailed({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const [principals, setPrincipals] = useState(() => readShareFailed(projectId));
  const share = useUpdateResourcePermissionsMutation();

  if (!principals) {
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
