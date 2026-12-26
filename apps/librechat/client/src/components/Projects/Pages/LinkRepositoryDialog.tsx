import { useId, useState } from 'react';
import {
  Button,
  ControlCombobox,
  Input,
  Label,
  OGDialog,
  OGDialogTemplate,
  Spinner,
} from '@librechat/client';
import type { ProjectRepository } from '~/data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useGithubChoicesQuery,
  useGithubSignIn,
  useGithubStatusQuery,
  useLinkRepository,
} from '~/data-provider';
import { useLocalize } from '~/hooks';
import { useAccountAllowed, useNoPermissionText } from '~/hooks/Nav/useTenantSections';

const ERRORS: Record<string, TranslationKeys> = {
  not_installed: 'com_ui_project_code_error_not_installed',
  forbidden: 'com_ui_project_code_error_forbidden',
  bad_branch: 'com_ui_project_code_error_bad_branch',
  bad_folder: 'com_ui_project_code_error_bad_folder',
  archived: 'com_ui_project_code_error_archived',
  too_many: 'com_ui_project_code_error_limit',
};

const codeOf = (error: unknown): string =>
  (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code ?? '';

/** Picks a repository the person reads on GitHub, its branch and a folder of it, and links it to the project. */
export default function LinkRepositoryDialog({
  projectId,
  again,
  open,
  onOpenChange,
}: {
  projectId: string;
  /** The link being made again: its repository, branch and folder are already filled in. */
  again?: ProjectRepository;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const localize = useLocalize();
  const branchId = useId();
  const folderId = useId();
  const [chosen, setChosen] = useState(again ? String(again.repositoryId) : '');
  const [branch, setBranch] = useState(again?.branch ?? '');
  const [folder, setFolder] = useState(again?.folder ?? '');
  const status = useGithubStatusQuery(open);
  const signedIn = status.data?.account != null;
  const choices = useGithubChoicesQuery(open && signedIn);
  const signIn = useGithubSignIn();
  const mayConnect = useAccountAllowed('github');
  const noPermission = useNoPermissionText();
  const link = useLinkRepository(projectId);
  const repositories = choices.data?.repositories ?? [];
  const picked = repositories.find((each) => String(each.repositoryId) === chosen);
  /** A token GitHub no longer takes is a sign-in to make again. */
  const mustSignIn = status.data != null && (!signedIn || codeOf(choices.error) === 'sign_in');

  const submit = () => {
    if (!chosen) {
      return;
    }
    link.mutate(
      { repositoryId: Number(chosen), branch: branch.trim(), folder: folder.trim() },
      { onSuccess: () => onOpenChange(false) },
    );
  };

  const installUrl = status.data?.app?.installUrl;
  let body = <Spinner className="size-5" />;
  if (mustSignIn) {
    body = (
      <div className="space-y-3">
        <p className="text-text-secondary text-sm">{localize('com_ui_project_code_sign_in_why')}</p>
        {mayConnect ? (
          <Button
            type="button"
            variant="outline"
            disabled={signIn.isLoading}
            onClick={() => signIn.mutate(`/projects/${projectId}?code=link`)}
          >
            {localize('com_ui_project_code_sign_in')}
          </Button>
        ) : (
          <p className="text-text-secondary text-sm">{noPermission}</p>
        )}
      </div>
    );
  } else if (status.isError || choices.isError) {
    body = (
      <p className="text-text-secondary text-sm">{localize('com_ui_project_code_unavailable')}</p>
    );
  } else if (choices.data) {
    body = (
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="space-y-2">
          <Label className="text-sm font-medium">
            {localize('com_ui_project_code_repository')}
          </Label>
          <ControlCombobox
            variant="field"
            isCollapsed={false}
            portal={false}
            selectedValue={chosen}
            displayValue={picked?.fullName ?? again?.fullName}
            selectPlaceholder={localize('com_ui_project_code_pick')}
            searchPlaceholder={localize('com_ui_project_code_search')}
            ariaLabel={localize('com_ui_project_code_repository')}
            items={repositories.map((each) => ({
              value: String(each.repositoryId),
              label: each.fullName,
            }))}
            setValue={(value) => {
              setChosen(value);
              setBranch('');
              setFolder('');
              link.reset();
            }}
          />
          {installUrl ? (
            <a
              href={installUrl}
              target="_blank"
              rel="noreferrer"
              className="text-text-secondary inline-block text-xs"
            >
              {localize('com_ui_project_code_missing')}
            </a>
          ) : null}
        </div>
        <div className="space-y-2">
          <Label htmlFor={branchId} className="text-sm font-medium">
            {localize('com_ui_project_code_branch')}
          </Label>
          <Input
            id={branchId}
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
            placeholder={picked?.defaultBranch}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={folderId} className="text-sm font-medium">
            {localize('com_ui_project_code_folder')}
          </Label>
          <Input
            id={folderId}
            value={folder}
            onChange={(event) => setFolder(event.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
      </form>
    );
  }

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogTemplate
        title={localize('com_ui_project_code_link')}
        showCloseButton={false}
        className="w-11/12 max-w-md"
        main={
          <div className="space-y-4">
            <p className="text-text-primary text-sm">{localize('com_ui_project_code_who')}</p>
            {body}
            {link.isError ? (
              <p role="alert" className="text-text-destructive text-sm">
                {localize(ERRORS[codeOf(link.error)] ?? 'com_ui_project_code_error')}
              </p>
            ) : null}
          </div>
        }
        buttons={
          mustSignIn ? undefined : (
            <Button
              type="button"
              variant="submit"
              disabled={!chosen || link.isLoading}
              onClick={submit}
            >
              {link.isLoading ? (
                <Spinner className="size-4" />
              ) : (
                localize('com_ui_project_work_link')
              )}
            </Button>
          )
        }
      />
    </OGDialog>
  );
}
