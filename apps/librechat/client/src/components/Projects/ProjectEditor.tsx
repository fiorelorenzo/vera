import { useEffect, useRef, useState } from 'react';
import { Folder } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { Button, Input, Label, Textarea, useToastContext } from '@librechat/client';
import { InlineMark } from '~/components/Loading';
import {
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
  MAX_CHAT_PROJECT_NAME_LENGTH,
} from 'librechat-data-provider';
import type { KeyboardEvent, MutableRefObject, RefObject } from 'react';
import type { TChatProject } from 'librechat-data-provider';
import { useUpdateProjectMutation, useGetStartupConfig } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import ProjectParentField from './ProjectParentField';
import ProjectVoiceField from './ProjectVoiceField';
import ProjectMemoryField, { tagsOf } from './ProjectMemoryField';
import ProjectModelField from '~/components/Chat/Input/ModelChoice/ProjectModelField';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export type ProjectEditorProps = {
  project: TChatProject;
  onDone: () => void;
  layout?: 'workspace' | 'dialog';
  inputRef?: RefObject<HTMLInputElement>;
  initialField?: 'name' | 'description';
  /** A host that outlives the editor, such as a dialog, passes its own mutation so the
   *  save settles (and reports) even if the editor unmounts first. */
  updateProject?: ReturnType<typeof useUpdateProjectMutation>;
  /** Set from the moment a save is submitted until it settles; a host reads it to refuse
   *  dismissal before the mutation's own loading state has rendered. */
  savingRef?: MutableRefObject<boolean>;
};

/** TENANT-ONLY: the account's refusal of a model the person may not pick for a project. */
const isModelRefusal = (error: unknown): boolean => {
  const response = (error as { response?: { status?: number; data?: { error?: string } } } | null)
    ?.response;
  return response?.status === 403 || response?.data?.error === 'model_not_allowed';
};

type ProjectEditorForm = {
  name: string;
  description: string;
};

export default function ProjectEditor({
  project,
  onDone,
  layout = 'workspace',
  inputRef,
  initialField = 'name',
  updateProject: hostUpdateProject,
  savingRef,
}: ProjectEditorProps) {
  const localize = useLocalize();
  const ownUpdateProject = useUpdateProjectMutation();
  const updateProject = hostUpdateProject ?? ownUpdateProject;
  const { data: startupConfig } = useGetStartupConfig();
  const descriptionLimit =
    startupConfig?.projects?.maxDescriptionLength ?? MAX_CHAT_PROJECT_DESCRIPTION_LENGTH;
  const { showToast } = useToastContext();
  const [modelOverride, setModelOverride] = useState<string | null>(project.modelOverride ?? null);
  const [parentProjectId, setParentProjectId] = useState<string | null>(
    project.parentProjectId ?? null,
  );
  const [voice, setVoice] = useState<string | null>(project.voice ?? null);
  const savedTags = (project.memoryTags ?? []).join(', ');
  const [memoryTags, setMemoryTags] = useState(savedTags);
  const ownSavingRef = useRef(false);
  const isSavingRef = savingRef ?? ownSavingRef;
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const {
    register,
    handleSubmit,
    setFocus,
    formState: { errors },
  } = useForm<ProjectEditorForm>({
    defaultValues: {
      name: project.name,
      description: project.description ?? '',
    },
  });
  const nameRegistration = register('name', {
    validate: (value) => value.trim().length > 0 || localize('com_ui_field_required'),
    maxLength: {
      value: MAX_CHAT_PROJECT_NAME_LENGTH,
      message: localize('com_ui_field_max_length', {
        field: localize('com_ui_project_name'),
        length: MAX_CHAT_PROJECT_NAME_LENGTH,
      }),
    },
  });
  const descriptionRegistration = register('description', {
    maxLength: {
      value: descriptionLimit,
      message: localize('com_ui_field_max_length', {
        field: localize('com_ui_description'),
        length: descriptionLimit,
      }),
    },
  });
  const isBusy = updateProject.isLoading;
  const isWorkspace = layout === 'workspace';
  const labelClassName = isWorkspace ? 'sr-only' : undefined;
  const buttonSize = isWorkspace ? 'sm' : 'default';
  const nameId = `project-editor-${project._id}-name`;
  const descriptionId = `project-editor-${project._id}-description`;
  const nameErrorId = `${nameId}-error`;
  const descriptionErrorId = `${descriptionId}-error`;

  useEffect(() => {
    const focusField = () => setFocus(initialField);
    /** Sidebar navigation can mount this form before the pane loses `inert`. */
    const inertAncestor = nameInputRef.current?.closest('[inert]');
    if (!inertAncestor) {
      focusField();
      return;
    }

    const observer = new MutationObserver(() => {
      if (nameInputRef.current?.closest('[inert]')) {
        return;
      }
      observer.disconnect();
      focusField();
    });
    observer.observe(inertAncestor, { attributes: true, attributeFilter: ['inert'] });
    return () => observer.disconnect();
  }, [initialField, setFocus]);

  const assignNameRef = (node: HTMLInputElement | null) => {
    nameRegistration.ref(node);
    nameInputRef.current = node;
    if (inputRef) {
      (inputRef as MutableRefObject<HTMLInputElement | null>).current = node;
    }
  };

  const onSubmit = ({ name, description }: ProjectEditorForm) => {
    if (isSavingRef.current || updateProject.isLoading) {
      return;
    }

    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (!trimmedName) {
      return;
    }

    const modelChanged = modelOverride !== (project.modelOverride ?? null);
    const moved = parentProjectId !== (project.parentProjectId ?? null);
    const rebound = voice !== (project.voice ?? null);
    const retagged = memoryTags !== savedTags;
    const isOnlyModelChanged =
      trimmedName === project.name && trimmedDescription === (project.description ?? '').trim();
    const isUnchanged = isOnlyModelChanged && !modelChanged && !moved && !rebound && !retagged;
    const failureKey = (error: unknown) => {
      if (isModelRefusal(error)) {
        return 'com_ui_model_override_refused';
      }
      return isOnlyModelChanged ? 'com_ui_model_override_error' : 'com_ui_project_rename_error';
    };
    if (isUnchanged) {
      onDone();
      return;
    }

    isSavingRef.current = true;
    updateProject.mutate(
      {
        projectId: project._id,
        name: trimmedName,
        description: trimmedDescription,
        ...(modelChanged ? { modelOverride } : {}),
        ...(moved ? { parentProjectId } : {}),
        ...(rebound ? { voice } : {}),
        ...(retagged ? { memoryTags: tagsOf(memoryTags) } : {}),
      },
      {
        onSuccess: () => {
          isSavingRef.current = false;
          onDone();
        },
        onError: (error) => {
          isSavingRef.current = false;
          showToast({
            message: localize(failureKey(error)),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!isSavingRef.current && !updateProject.isLoading) {
        onDone();
      }
    }
  };

  return (
    <form
      onSubmit={handleSubmit(onSubmit)}
      onKeyDown={handleKeyDown}
      aria-busy={isBusy}
      className={cn('flex w-full min-w-0 flex-col', isWorkspace ? 'gap-4' : 'gap-3')}
    >
      <div
        className={cn(
          'min-w-0',
          isWorkspace
            ? 'grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-3'
            : 'flex flex-col gap-4',
        )}
      >
        {isWorkspace ? (
          <span
            className="bg-surface-secondary text-text-secondary flex size-12 shrink-0 items-center justify-center rounded-2xl"
            aria-hidden="true"
          >
            <Folder className="size-6" aria-hidden="true" />
          </span>
        ) : null}
        <div className={cn('w-full min-w-0', !isWorkspace && 'space-y-2')}>
          <Label htmlFor={nameId} className={labelClassName}>
            {localize('com_ui_project_name')}
          </Label>
          <Input
            {...nameRegistration}
            ref={assignNameRef}
            id={nameId}
            required
            readOnly={isBusy}
            maxLength={MAX_CHAT_PROJECT_NAME_LENGTH}
            aria-invalid={errors.name ? 'true' : 'false'}
            aria-describedby={errors.name ? nameErrorId : undefined}
            variant={isWorkspace ? 'title' : undefined}
            className="w-full max-w-full min-w-0 overflow-hidden wrap-anywhere"
          />
          {errors.name ? (
            <p id={nameErrorId} role="alert" className="text-text-destructive mt-1 text-xs">
              {errors.name.message}
            </p>
          ) : null}
        </div>
        <div className={cn('w-full min-w-0', isWorkspace ? 'col-span-2' : 'space-y-2')}>
          <Label htmlFor={descriptionId} className={labelClassName}>
            {localize('com_ui_description')}{' '}
            <span className={cn(!isWorkspace && 'text-text-secondary font-normal')}>
              {localize('com_ui_optional')}
            </span>
          </Label>
          <Textarea
            {...descriptionRegistration}
            id={descriptionId}
            rows={3}
            readOnly={isBusy}
            maxLength={descriptionLimit}
            aria-invalid={errors.description ? 'true' : 'false'}
            aria-describedby={errors.description ? descriptionErrorId : undefined}
            variant="transparent"
            className={cn(
              'w-full max-w-full min-w-0 resize-none overflow-y-auto wrap-anywhere',
              isWorkspace ? 'h-24 max-h-32' : 'h-24 max-h-40',
            )}
          />
          {errors.description ? (
            <p id={descriptionErrorId} role="alert" className="text-text-destructive mt-1 text-xs">
              {errors.description.message}
            </p>
          ) : null}
        </div>
        {!isWorkspace ? (
          <ProjectParentField
            projectId={project._id}
            value={parentProjectId}
            onChange={setParentProjectId}
            disabled={isBusy}
          />
        ) : null}
        {!isWorkspace ? (
          <ProjectVoiceField value={voice} onChange={setVoice} disabled={isBusy} />
        ) : null}
        {!isWorkspace ? (
          <ProjectMemoryField value={memoryTags} onChange={setMemoryTags} disabled={isBusy} />
        ) : null}
        {!isWorkspace ? (
          <ProjectModelField value={modelOverride} onChange={setModelOverride} disabled={isBusy} />
        ) : null}
      </div>
      <div className={cn('flex min-w-0 justify-end', isWorkspace ? 'gap-2' : 'gap-4 pt-2')}>
        <Button
          type="button"
          variant="outline"
          size={buttonSize}
          onClick={onDone}
          disabled={isBusy}
        >
          {localize('com_ui_cancel')}
        </Button>
        <Button
          type="submit"
          variant="submit"
          size={buttonSize}
          disabled={isBusy}
          aria-label={localize('com_ui_save')}
        >
          {isBusy ? <InlineMark /> : localize('com_ui_save')}
        </Button>
      </div>
    </form>
  );
}
