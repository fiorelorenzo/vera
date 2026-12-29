import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { Lock, Users, X } from 'lucide-react';
import {
  MAX_CHAT_PROJECT_NAME_LENGTH,
  PermissionTypes,
  Permissions,
  ResourceType,
} from 'librechat-data-provider';
import {
  Button,
  Input,
  Label,
  OGDialog,
  OGDialogContent,
  OGDialogTitle,
  useToastContext,
} from '@librechat/client';
import { useUpdateResourcePermissionsMutation } from 'librechat-data-provider/react-query';
import type { TChatProject, TPrincipal } from 'librechat-data-provider';
import type { PeopleChanges } from '~/components/Sharing/audienceDraft';
import {
  NO_PEOPLE_CHANGES,
  addPeople,
  applyPeopleChanges,
  changePerson,
  removePerson,
} from '~/components/Sharing/audienceDraft';
import UnifiedPeopleSearch from '~/components/Sharing/PeoplePicker/UnifiedPeopleSearch';
import { LevelSelect, PersonRow, levelsOf } from '~/components/Sharing/AudiencePeople';
import TeamAudience, { isTeam } from '~/components/Sharing/TeamAudience';
import { useTeams } from '~/data-provider/Teams';
import usePrincipalName from '~/components/Sharing/usePrincipalName';
import { principalKey } from '~/components/Sharing/shareChanges';
import { useHasAccess, useLocalize, usePeoplePickerPermissions } from '~/hooks';
import { useCreateProjectMutation, useGetStartupConfig } from '~/data-provider';
import { usePagePhone } from '~/components/PageShell';
import ProjectParentField from './ProjectParentField';
import { keepShareFailed } from './firstSteps';
import { getResourceConfig, cn } from '~/utils';

type ProjectCreateDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (project: TChatProject) => void;
  children?: ReactNode;
  triggerRef?: MutableRefObject<HTMLButtonElement | null>;
};

export default function ProjectCreateDialog({
  open,
  onOpenChange,
  onCreated,
  children,
  triggerRef,
}: ProjectCreateDialogProps) {
  const localize = useLocalize();
  const formId = useId();
  const phone = usePagePhone();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [name, setName] = useState('');
  const [parentProjectId, setParentProjectId] = useState<string | null>(null);
  const [nesting, setNesting] = useState(false);
  const [who, setWho] = useState<'me' | 'people'>('me');
  const [people, setPeople] = useState<PeopleChanges<TPrincipal>>(NO_PEOPLE_CHANGES);
  const [busy, setBusy] = useState(false);
  const createProject = useCreateProjectMutation();
  const share = useUpdateResourcePermissionsMutation();
  const { data: startupConfig } = useGetStartupConfig();
  const pagesOn = startupConfig?.projectPagesEnabled === true;
  const { showToast } = useToastContext();
  const principalName = usePrincipalName();
  const maySharePermission = useHasAccess({
    permissionType: PermissionTypes.SHARED_LINKS,
    permission: Permissions.CREATE,
  });
  const { hasPeoplePickerAccess, peoplePickerTypeFilter } = usePeoplePickerPermissions();
  /** As the project's own share panel: who may not share is not offered it. */
  const mayShare = pagesOn && maySharePermission && hasPeoplePickerAccess;
  const config = getResourceConfig(ResourceType.PROJECT);
  const picked = applyPeopleChanges<TPrincipal>([], people, principalKey);
  /* TENANT-ONLY: the person's teams are offered here too, where there is one they may put a project in. */
  const hasTeams =
    useTeams()?.teams.some((team) => team.kind === 'home' || team.can.includes('content.add')) ===
    true;
  const setTeam = (team: TPrincipal, accessRoleId: TPrincipal['accessRoleId']) => {
    const key = principalKey(team);
    setPeople((now) =>
      accessRoleId == null
        ? removePerson(now, [], key, principalKey)
        : changePerson(addPeople<TPrincipal>(now, [], [team], principalKey), key, { accessRoleId }),
    );
  };
  const sharing = mayShare && who === 'people';
  const ready = name.trim() !== '' && !(sharing && picked.length === 0);

  useEffect(() => {
    if (!open) {
      return;
    }
    const frameId = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frameId);
  }, [open]);

  const resetForm = () => {
    setName('');
    setParentProjectId(null);
    setNesting(false);
    setWho('me');
    setPeople(NO_PEOPLE_CHANGES);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    /* What is being made is seen through: closing would not stop it, and it would still open. */
    if (!nextOpen && busy) {
      return;
    }
    onOpenChange(nextOpen);
    if (!nextOpen) {
      resetForm();
    }
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ready || busy) {
      return;
    }
    setBusy(true);
    try {
      const project = await createProject.mutateAsync({
        name: name.trim(),
        ...(parentProjectId ? { parentProjectId } : {}),
      });
      if (sharing) {
        /* Kept before it is sent: a reload in between leaves the project private with its page offering to share it. */
        keepShareFailed(project._id, picked);
        try {
          await share.mutateAsync({
            resourceType: ResourceType.PROJECT,
            resourceId: project._id,
            data: { updated: picked, removed: [] },
          });
          keepShareFailed(project._id, null);
        } catch (error) {
          /* The project is made and private: its page says so and offers to try again. */
          console.error('Error sharing the new project:', error);
        }
      }
      resetForm();
      onOpenChange(false);
      onCreated?.(project);
    } catch {
      showToast({ message: localize('com_ui_project_create_error'), status: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const choice = (value: 'me' | 'people', label: string, Icon: typeof Lock) => (
    <label
      className={cn(
        'focus-within:ring-ring-primary flex min-h-20 cursor-pointer flex-col justify-center gap-1 rounded-xl border p-3 focus-within:ring-2',
        who === value ? 'border-border-xheavy bg-surface-secondary' : 'border-border-light',
      )}
    >
      <input
        type="radio"
        name={`${formId}-who`}
        value={value}
        checked={who === value}
        onChange={() => setWho(value)}
        className="sr-only"
      />
      <Icon className="text-text-secondary size-4" aria-hidden="true" />
      <span className="text-text-primary text-sm font-medium">{label}</span>
    </label>
  );

  const form = (
    <form id={formId} onSubmit={handleCreate} className="flex flex-col gap-4">
      <div className="space-y-2">
        <Label htmlFor={`${formId}-name`} className="text-sm font-medium">
          {localize('com_ui_project_name')}
        </Label>
        <Input
          id={`${formId}-name`}
          ref={inputRef}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={localize('com_ui_project_name_placeholder')}
          maxLength={MAX_CHAT_PROJECT_NAME_LENGTH}
          className="w-full max-md:min-h-11"
        />
      </div>
      {mayShare ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="text-text-primary mb-2 text-sm font-medium">
            {localize('com_ui_project_who')}
          </legend>
          <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
            {choice('me', localize('com_ui_project_only_you'), Lock)}
            {choice(
              'people',
              localize(
                hasTeams ? 'com_ui_project_some_people_teams' : 'com_ui_project_some_people',
              ),
              Users,
            )}
          </div>
        </fieldset>
      ) : null}
      {sharing && config ? (
        <div className="flex flex-col gap-2">
          <ul data-testid="project-create-people" className="flex flex-col">
            {picked
              .filter((person) => !isTeam(person))
              .map((person) => {
                const key = principalKey(person);
                const label = principalName(person);
                return (
                  <PersonRow
                    key={key}
                    principal={person}
                    name={label}
                    detail={person.email}
                    testId={`project-create-person-${key}`}
                  >
                    <LevelSelect
                      levels={levelsOf(config)}
                      value={person.accessRoleId}
                      label={localize('com_audience_level', { name: label })}
                      disabled={busy}
                      onChange={(accessRoleId) =>
                        setPeople((now) => changePerson(now, key, { accessRoleId }))
                      }
                      onRemove={() => setPeople((now) => removePerson(now, [], key, principalKey))}
                      testId={`project-create-level-${key}`}
                    />
                  </PersonRow>
                );
              })}
          </ul>
          <TeamAudience
            held={[]}
            chosen={picked}
            levels={levelsOf(config)}
            disabled={busy}
            project={{ detaches: false }}
            onSet={setTeam}
            testId="project-create"
          />
          <UnifiedPeopleSearch
            onAddPeople={(found) =>
              setPeople((now) =>
                addPeople<TPrincipal>(
                  now,
                  [],
                  found.map((person) => ({
                    ...person,
                    accessRoleId: config.defaultViewerRoleId,
                  })),
                  principalKey,
                ),
              )
            }
            typeFilter={peoplePickerTypeFilter}
            excludeIds={picked.map((person) => person.idOnTheSource)}
            label={localize('com_chat_share_search')}
            placeholder={localize('com_chat_share_search')}
          />
        </div>
      ) : null}
      {pagesOn && nesting ? (
        <ProjectParentField value={parentProjectId} onChange={setParentProjectId} />
      ) : null}
    </form>
  );

  const buttons = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      {pagesOn && !nesting ? (
        <Button
          type="button"
          variant="ghost"
          className="max-md:min-h-11"
          onClick={() => setNesting(true)}
        >
          {localize('com_ui_project_put_inside')}
        </Button>
      ) : (
        <span />
      )}
      <Button
        type="submit"
        form={formId}
        variant="submit"
        loading={busy}
        disabled={!ready || busy}
        aria-label={localize('com_ui_create_project')}
        className="active:scale-[0.96] motion-reduce:active:scale-100 max-md:min-h-11"
      >
        {localize('com_ui_create_project')}
      </Button>
    </div>
  );

  const title = (
    <div className="flex items-center justify-between gap-2">
      <OGDialogTitle className="text-text-primary text-base font-semibold">
        {localize('com_ui_create_project')}
      </OGDialogTitle>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={localize('com_ui_close')}
        onClick={() => handleOpenChange(false)}
        className="-me-2 size-9 shrink-0 max-md:size-11"
      >
        <X className="size-4" aria-hidden="true" />
      </Button>
    </div>
  );

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
      {children}
      {phone ? (
        <OGDialogContent
          bare
          showCloseButton={false}
          aria-describedby={undefined}
          /* The visible part of the screen, not the layout's: a phone's keyboard covers the rest. */
          className="fixed inset-x-0 bottom-[calc(100%-var(--app-top,0px)-var(--app-height,100%))] mx-auto flex max-h-[calc(var(--app-height,100dvh)*0.92)] w-full max-w-2xl flex-col"
        >
          <div className="border-border-light bg-surface-dialog animate-in slide-in-from-bottom flex min-h-0 flex-col gap-4 overflow-y-auto rounded-t-2xl border-t px-4 py-4 text-start duration-200 motion-reduce:animate-none">
            {title}
            {form}
            {buttons}
          </div>
        </OGDialogContent>
      ) : (
        <OGDialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="flex max-h-[85dvh] w-11/12 max-w-md flex-col gap-4 overflow-y-auto"
        >
          {title}
          {form}
          {buttons}
        </OGDialogContent>
      )}
    </OGDialog>
  );
}
