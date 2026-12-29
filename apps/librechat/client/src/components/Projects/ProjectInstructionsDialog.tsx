import { useEffect, useId, useRef } from 'react';
import { Info } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { useQueryClient } from '@tanstack/react-query';
import { MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH, QueryKeys } from 'librechat-data-provider';
import {
  Button,
  Label,
  OGDialog,
  OGDialogTemplate,
  Spinner,
  Textarea,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { RefObject } from 'react';
import {
  useUpdateProjectMutation,
  useEditInstructionsMutation,
  useGetStartupConfig,
} from '~/data-provider';
import ProjectInstructionHistory from './ProjectInstructionHistory';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

type ProjectInstructionsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: TChatProject;
  triggerRef?: RefObject<HTMLButtonElement | null>;
};

type InstructionsForm = {
  instructions: string;
};

type ConflictError = { response?: { status?: number; data?: { code?: string } } };

const isProjectConflict = (error: unknown): boolean => {
  const { response } = (error ?? {}) as ConflictError;
  return response?.status === 409 && response.data?.code === 'CHAT_PROJECT_CONFLICT';
};

export default function ProjectInstructionsDialog({
  open,
  onOpenChange,
  project,
  triggerRef,
}: ProjectInstructionsDialogProps) {
  const localize = useLocalize();
  const formId = useId();
  const { data: startupConfig } = useGetStartupConfig();
  const instructionsLimit =
    startupConfig?.projects?.maxInstructionsLength ?? MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH;
  const queryClient = useQueryClient();
  const updateProject = useUpdateProjectMutation();
  const editShared = useEditInstructionsMutation();
  const { showToast } = useToastContext();
  const dialogSessionRef = useRef(0);
  const wasOpenRef = useRef(open);
  const keepDraftRef = useRef(false);
  const { register, handleSubmit, reset, watch, setFocus, setValue } = useForm<InstructionsForm>({
    defaultValues: { instructions: project.instructions ?? '' },
  });
  const instructions = watch('instructions');
  const isBusy = updateProject.isLoading || editShared.isLoading;
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      dialogSessionRef.current += 1;
    }
    wasOpenRef.current = open;
    if (!open) {
      keepDraftRef.current = false;
    }
    if (open && !keepDraftRef.current) {
      reset({ instructions: project.instructions ?? '' });
    }
  }, [open, project.instructions, reset]);

  const onSubmit = ({ instructions: value }: InstructionsForm) => {
    if (isBusy) {
      return;
    }

    const submittedSession = dialogSessionRef.current;
    const change = {
      projectId: project._id,
      instructions: value.trim(),
      contextRevision: project.contextRevision ?? 0,
    };
    /* TENANT-ONLY: an editor of a team's project writes the instructions alone, never the record. */
    const mutation = project.access ? editShared : updateProject;
    mutation.mutate(change, {
      onSuccess: () => {
        if (dialogSessionRef.current === submittedSession) {
          onOpenChange(false);
        }
      },
      onError: (error) => {
        if (isProjectConflict(error)) {
          keepDraftRef.current = true;
          void queryClient.invalidateQueries({
            queryKey: [QueryKeys.project, project._id],
            refetchType: 'all',
          });
          showToast({
            message: localize('com_ui_project_conflict_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
          return;
        }
        showToast({
          message: localize('com_ui_project_instructions_error'),
          severity: NotificationSeverity.ERROR,
          showIcon: true,
        });
      },
    });
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isBusy) {
      return;
    }
    onOpenChange(nextOpen);
  };

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize('com_ui_project_instructions')}
        showCloseButton={false}
        cancelDisabled={isBusy}
        className="w-11/12 max-w-3xl"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          setFocus('instructions');
        }}
        onCloseAutoFocus={(event) => {
          if (triggerRef?.current) {
            event.preventDefault();
            triggerRef.current.focus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (isBusy) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isBusy) {
            event.preventDefault();
          }
        }}
        main={
          <form
            id={formId}
            onSubmit={handleSubmit(onSubmit)}
            aria-busy={isBusy}
            className="flex flex-col gap-3"
          >
            <div className="space-y-2">
              <div className="flex items-center gap-1">
                <Label htmlFor={`${formId}-instructions`} className="text-sm font-medium">
                  {localize('com_ui_project_instructions_label')}
                </Label>
                <TooltipAnchor
                  description={localize('com_ui_project_instructions_help')}
                  render={
                    <Button
                      type="button"
                      variant="section-action"
                      size="icon-xs"
                      className="relative after:absolute after:-inset-1.5"
                      aria-label={localize('com_ui_project_instructions_info')}
                      disabled={isBusy}
                    >
                      <Info className="size-3.5" aria-hidden="true" />
                    </Button>
                  }
                />
              </div>
              <Textarea
                id={`${formId}-instructions`}
                rows={18}
                maxLength={instructionsLimit}
                aria-describedby={`${formId}-instructions-help`}
                variant="document"
                /* TENANT-ONLY: shorter where the previous versions sit under it, so Save stays on a phone's screen. */
                className={cn(
                  'wrap-anywhere',
                  project.instructionsTeam
                    ? 'h-[clamp(8rem,26dvh,20rem)]'
                    : 'h-[clamp(12rem,50dvh,32rem)]',
                )}
                readOnly={isBusy}
                {...register('instructions')}
              />
              <p id={`${formId}-instructions-help`} className="sr-only">
                {localize('com_ui_project_instructions_help')}
              </p>
              <p className="text-text-tertiary text-end text-xs tabular-nums" aria-live="polite">
                {instructions.length}/{instructionsLimit}
              </p>
            </div>
            {project.instructionsTeam ? (
              <ProjectInstructionHistory
                projectId={project._id}
                open={open}
                disabled={isBusy}
                owner={project.access == null}
                onUse={(text) => {
                  setValue('instructions', text, { shouldDirty: true });
                  setFocus('instructions');
                }}
              />
            ) : null}
          </form>
        }
        buttons={
          <Button
            type="submit"
            form={formId}
            variant="submit"
            disabled={isBusy}
            aria-label={isBusy ? localize('com_ui_saving') : localize('com_ui_save')}
          >
            {isBusy ? <Spinner className="size-4" aria-hidden="true" /> : localize('com_ui_save')}
          </Button>
        }
      />
    </OGDialog>
  );
}
