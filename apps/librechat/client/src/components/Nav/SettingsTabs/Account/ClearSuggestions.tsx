/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Quick prompts").
 *
 * "Clear suggestions" (LOR-762) in the person's own Account settings: deletes the quick prompts written for them and stops the
 * background job for them. It is their own data and the one write the feature adds, so it asks once.
 */
import { useState } from 'react';
import {
  Label,
  Button,
  OGDialog,
  OGDialogClose,
  OGDialogTrigger,
  useToastContext,
  OGDialogTemplate,
} from '@librechat/client';
import { useClearQuickPromptsMutation } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

export default function ClearSuggestions() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [open, setOpen] = useState(false);
  const clear = useClearQuickPromptsMutation();

  const onClear = () =>
    clear.mutate(undefined, {
      onSuccess: () =>
        showToast({
          message: localize('com_ui_quick_prompts_cleared'),
          severity: NotificationSeverity.SUCCESS,
          showIcon: true,
        }),
      onError: () =>
        showToast({
          message: localize('com_ui_quick_prompts_clear_error'),
          severity: NotificationSeverity.ERROR,
          showIcon: true,
        }),
    });

  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <Label id="clear-suggestions-label">{localize('com_ui_quick_prompts_clear')}</Label>
        <p className="text-text-secondary mt-1 text-xs">
          {localize('com_ui_quick_prompts_clear_description')}
        </p>
      </div>
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogTrigger asChild>
          <Button
            aria-labelledby="clear-suggestions-label"
            variant="outline"
            disabled={clear.isLoading}
            onClick={() => setOpen(true)}
          >
            {localize('com_ui_clear')}
          </Button>
        </OGDialogTrigger>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_quick_prompts_clear')}
          className="max-w-[450px]"
          main={
            <Label className="break-words">{localize('com_ui_quick_prompts_clear_confirm')}</Label>
          }
          selection={
            <OGDialogClose asChild>
              <Button
                aria-label={localize('com_ui_quick_prompts_clear')}
                loading={clear.isLoading}
                variant="submit"
                className="border-none font-normal max-sm:order-first max-sm:w-full sm:order-none"
                onClick={onClear}
              >
                {localize('com_ui_quick_prompts_clear')}
              </Button>
            </OGDialogClose>
          }
        />
      </OGDialog>
    </div>
  );
}
