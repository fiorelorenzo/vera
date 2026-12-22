import { Dropdown, useToastContext } from '@librechat/client';
import {
  useGetStartupConfig,
  useGetUserQuery,
  useSetDelegatedModelMutation,
} from '~/data-provider';
import { useLocalize } from '~/hooks';

/** The dropdown has no empty value: the installation's model. */
const INSTALLATION = 'installation';

/**
 * Settings, Account: the model work handed to each delegated voice runs on in the person's own chats. The installation's first, then
 * the models their role grants them; the head checks the grant again on every run.
 */
export default function DelegatedModels() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { data: config } = useGetStartupConfig();
  const { data: user } = useGetUserQuery();
  const mutation = useSetDelegatedModelMutation({
    onError: () =>
      showToast({ message: localize('com_ui_error_updating_preferences'), status: 'error' }),
  });

  /* A model granted on two accounts is one choice: the run takes whichever account of the person's serves it. */
  const granted = new Map<string, string>(
    (config?.modelChoices ?? []).flatMap((group) =>
      group.models.map((model) => [`${group.providerId}/${model.id}`, model.label] as const),
    ),
  );

  return (
    <div className="flex flex-col gap-4">
      <p className="text-text-secondary text-xs">{localize('com_ui_chat_models_description')}</p>
      {(config?.delegatedVoices ?? []).map(({ voice, label }) => {
        const name = config?.modelSpecs?.list.find((spec) => spec.name === voice)?.label ?? voice;
        const saved = user?.personalization?.delegatedModels?.find(
          (entry) => entry.voice === voice,
        )?.model;
        return (
          <div
            key={voice}
            data-testid={`chat-model-${voice}`}
            className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
          >
            <div id={`chat-model-${voice}-label`} className="text-text-primary text-sm">
              {name}
            </div>
            <Dropdown
              value={saved != null && granted.has(saved) ? saved : INSTALLATION}
              options={[
                {
                  value: INSTALLATION,
                  label:
                    label == null
                      ? localize('com_ui_chat_models_installation')
                      : localize('com_ui_chat_models_installation_named', { model: label }),
                },
                ...Array.from(granted, ([value, text]) => ({ value, label: text })),
              ]}
              onChange={(value) =>
                mutation.mutate({ voice, model: value === INSTALLATION ? null : value })
              }
              disabled={mutation.isLoading}
              testId={`chat-model-${voice}-choice`}
              aria-labelledby={`chat-model-${voice}-label`}
              className="shrink-0"
              triggerClassName="w-full sm:w-[22rem]"
            />
          </div>
        );
      })}
    </div>
  );
}
