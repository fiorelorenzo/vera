import { useId, useState } from 'react';
import {
  Button,
  Dropdown,
  Input,
  Label,
  OGDialog,
  OGDialogTemplate,
  Spinner,
  useToastContext,
} from '@librechat/client';
import { useLinkTrackerProject, useTrackerProjectsQuery, useGithubSignIn } from '~/data-provider';
import type { ProjectWork } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';
import { useAccountAllowed, useNoPermissionText } from '~/hooks/Nav/useTenantSections';

/** Links one tracker project: the connector, then a Linear project of the person's or the key of a Jira one. */
export default function LinkWorkDialog({
  projectId,
  connectors,
  initialServer = '',
  open,
  onOpenChange,
}: {
  projectId: string;
  connectors: ProjectWork['connectors'];
  /** The connector chosen when it opens. */
  initialServer?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const connectorLabel = useId();
  const projectLabel = useId();
  const [server, setServer] = useState(initialServer);
  const [chosen, setChosen] = useState('');
  const connector = connectors.find((c) => c.server === server) ?? connectors[0];
  const isJira = connector?.kind === 'jira';
  const choices = useTrackerProjectsQuery(projectId, connector?.server ?? '', open && !isJira);
  const link = useLinkTrackerProject(projectId);
  const signIn = useGithubSignIn();
  const mayConnect = useAccountAllowed('github');
  const noPermission = useNoPermissionText();
  const id = chosen.trim();
  /** GitHub is read with the person's own sign-in, which they may not have made yet. */
  const mustSignIn =
    connector?.kind === 'github' &&
    (choices.error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code ===
      'sign_in';

  const submit = () => {
    if (!connector || !id) {
      return;
    }
    link.mutate(
      { server: connector.server, id },
      {
        onSuccess: () => {
          setChosen('');
          onOpenChange(false);
        },
        onError: () =>
          showToast({
            message: localize(
              isJira ? 'com_ui_project_work_no_key' : 'com_ui_project_work_link_error',
            ),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          }),
      },
    );
  };

  let field = (
    <Dropdown
      value={chosen}
      onChange={setChosen}
      options={(choices.data?.projects ?? []).map((p) => ({ value: p.id, label: p.name }))}
      variant="field"
      sameWidth
      aria-labelledby={projectLabel}
    />
  );
  if (isJira) {
    field = (
      <Input
        value={chosen}
        onChange={(event) => setChosen(event.target.value)}
        placeholder="ACME"
        autoCapitalize="characters"
        aria-labelledby={projectLabel}
      />
    );
  } else if (choices.isLoading) {
    field = <Spinner className="size-5" />;
  } else if (mustSignIn && !mayConnect) {
    field = <p className="text-text-secondary text-sm">{noPermission}</p>;
  } else if (mustSignIn) {
    field = (
      <Button
        type="button"
        variant="outline"
        disabled={signIn.isLoading}
        onClick={() => signIn.mutate(`/projects/${projectId}`)}
      >
        {localize('com_ui_project_code_sign_in')}
      </Button>
    );
  } else if (choices.isError) {
    field = (
      <p className="text-text-secondary text-sm">
        {localize('com_ui_project_work_error', { connector: connector?.title ?? '' })}
      </p>
    );
  }

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogTemplate
        title={localize('com_ui_project_work_link')}
        showCloseButton={false}
        className="w-11/12 max-w-md"
        main={
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <div className="space-y-2">
              <Label id={connectorLabel} className="text-sm font-medium">
                {localize('com_ui_project_work_connector')}
              </Label>
              <Dropdown
                value={connector?.server ?? ''}
                onChange={(next) => {
                  setServer(next);
                  setChosen('');
                }}
                options={connectors.map((c) => ({ value: c.server, label: c.title }))}
                variant="field"
                sameWidth
                aria-labelledby={connectorLabel}
              />
            </div>
            <div className="space-y-2">
              <Label id={projectLabel} className="text-sm font-medium">
                {localize(
                  isJira ? 'com_ui_project_work_key' : 'com_ui_project_work_tracker_project',
                )}
              </Label>
              {field}
            </div>
          </form>
        }
        buttons={
          <Button type="button" variant="submit" disabled={!id || link.isLoading} onClick={submit}>
            {link.isLoading ? <Spinner className="size-4" /> : localize('com_ui_project_work_link')}
          </Button>
        }
      />
    </OGDialog>
  );
}
