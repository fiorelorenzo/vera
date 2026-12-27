import { ClaudeIcon, GoogleMinimalIcon, OpenAIMinimalIcon } from '@librechat/client';
import { Boxes, Check, Cloud } from 'lucide-react';
import { useId } from 'react';
import type { ReactNode } from 'react';
import type { ModelChoice, ModelGroup } from './modelChoice';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/**
 * The provider's mark (a logo, never an initial). Claude's is its own orange spark, the others are plain
 * `currentColor` drawings that take the text's colour in both themes, so a provider never reads by colour alone. Claude wherever it is served (Anthropic, Vertex, a Claude plan), OpenAI for its own key and a ChatGPT plan, Google for Gemini; Bedrock a cloud and any other address a
 * neutral stack, since neither names one model maker. Hidden from assistive technology: the model's name is always beside it.
 */
function markOf(
  kind: string | undefined,
  service: string | undefined,
): { mark: ReactNode; svg?: string } {
  if (
    kind === 'anthropic' ||
    kind === 'vertex' ||
    (kind === 'subscription' && service === 'claude')
  ) {
    return { mark: <ClaudeIcon /> };
  }
  if (kind === 'openai' || (kind === 'subscription' && service === 'codex'))
    return { mark: <OpenAIMinimalIcon /> };
  if (kind === 'google') return { mark: <GoogleMinimalIcon /> };
  if (kind === 'bedrock') return { mark: <Cloud /> };
  return { mark: <Boxes /> };
}

export function ProviderGlyph({
  choice,
  className,
}: {
  /** The model in use or listed; undefined when it is not among the choices (a voice's own model), which draws the neutral mark. */
  choice: Pick<ModelChoice, 'providerKind' | 'providerService'> | undefined;
  className?: string;
}) {
  const { mark, svg } = markOf(choice?.providerKind, choice?.providerService);
  return (
    <span
      aria-hidden="true"
      data-testid="provider-glyph"
      className={cn(
        'text-text-secondary inline-flex shrink-0 items-center justify-center [&>svg]:size-full',
        svg,
        className ?? 'size-4',
      )}
    >
      {mark}
    </span>
  );
}

/** One model row's content: its label (indented to the group heading's name, whose mark stands for the provider) and, when it is the one in use, a check and the word. */
export function ModelRowContent({
  model,
  selected,
  selectedLabel,
}: {
  model: ModelChoice;
  selected: boolean;
  selectedLabel: string;
}) {
  return (
    <>
      <span aria-hidden="true" className="size-4 shrink-0" />
      <span className="text-text-primary min-w-0 flex-1 truncate text-left text-sm font-medium">
        {model.label}
      </span>
      {selected && (
        <>
          <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
          <span className="sr-only">{selectedLabel}</span>
        </>
      )}
    </>
  );
}

export const rowClasses = (selected: boolean) =>
  cn(
    'group flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 max-md:min-h-11',
    'outline-none motion-safe:transition-colors motion-safe:duration-theme-fast',
    'hover:bg-surface-hover data-[active-item]:bg-surface-hover',
    'focus-visible:ring-2 focus-visible:ring-ring-primary',
    selected && 'bg-surface-active-alt',
  );

export const groupLabelClasses = 'px-2.5 pb-1 pt-2 text-xs font-medium text-text-secondary';

/**
 * The group's second line: for a plan account `<plan name> · <address>` (the address is left out when there is none or it is the
 * heading already), for a key the words "API key", or "Your API key" for the person's own. Empty when there is nothing to say.
 */
export function useGroupSubtitle(
  group: Pick<ModelGroup, 'kind' | 'service' | 'label' | 'detail' | 'own'>,
) {
  const localize = useLocalize();
  if (group.kind !== 'subscription') {
    return localize(group.own === true ? 'com_ui_accounts_key_yours' : 'com_ui_model_api_key');
  }
  let plan: string | null = null;
  if (group.service === 'claude') {
    plan = localize('com_tenant_settings_models_service_claude');
  } else if (group.service === 'codex') {
    plan = localize('com_tenant_settings_models_service_codex');
  }
  const address = group.detail != null && group.detail !== group.label ? group.detail : null;
  return [plan, address].filter((part) => part != null).join(' \u00b7 ');
}

/**
 * What a group's heading holds, shared by the composer's menu, the project's field and the Settings preview: the provider's mark, the
 * account's name (or address, or the key's name) and under it the subtitle.
 */
export function ModelGroupHeadingContent({ group }: { group: ModelGroup }) {
  const subtitle = useGroupSubtitle(group);
  return (
    <>
      <ProviderGlyph
        choice={{ providerKind: group.kind, providerService: group.service }}
        className="mt-0.5 size-4"
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-text-primary truncate text-sm font-medium">{group.label}</span>
        {subtitle !== '' && (
          <span className="text-text-secondary truncate text-xs font-normal">{subtitle}</span>
        )}
      </span>
    </>
  );
}

export const groupHeadingClasses = 'flex items-start gap-3 px-2.5 pb-1 pt-2';

/** The muted line under the selected model: where the answer goes when this account reaches its limit. */
export function ModelAlsoOn({ model, className }: { model: ModelChoice; className?: string }) {
  const localize = useLocalize();
  if (model.alsoOn == null || model.alsoOn.length === 0) {
    return null;
  }
  return (
    <p
      role="presentation"
      data-testid="model-also-on"
      className={cn('text-text-secondary px-2.5 pb-1 pl-[2.375rem] text-xs', className)}
    >
      {localize('com_ui_model_also_on', { names: model.alsoOn.join(', ') })}
    </p>
  );
}

/**
 * The groups, read-only: what the composer's menu draws (the Settings preview of what a person sees). `selectedRef` marks one row;
 * `alsoOn` says under which rows the automatic-switch line shows: `selected` (the composer's rule) or `all` (a preview has no selection).
 */
export function ModelGroupList({
  groups,
  selectedRef = null,
  alsoOn = 'all',
  className,
}: {
  groups: ModelGroup[];
  selectedRef?: string | null;
  alsoOn?: 'selected' | 'all';
  className?: string;
}) {
  const localize = useLocalize();
  const idBase = useId();
  return (
    <div className={cn('flex flex-col', className)} data-testid="model-group-list">
      {groups.map((group) => {
        const headingId = `${idBase}-${group.id}`;
        return (
          <div key={group.id} role="group" aria-labelledby={headingId} className="flex flex-col">
            <div id={headingId} className={groupHeadingClasses}>
              <ModelGroupHeadingContent group={group} />
            </div>
            {group.models.map((model) => {
              const selected = model.ref === selectedRef;
              return (
                <div key={model.ref} className="flex flex-col">
                  <div
                    className={cn(
                      'flex w-full items-center gap-3 rounded-lg px-2.5 py-2',
                      selected && 'bg-surface-active-alt',
                    )}
                  >
                    <ModelRowContent
                      model={model}
                      selected={selected}
                      selectedLabel={localize('com_ui_model_override_selected')}
                    />
                  </div>
                  {(alsoOn === 'all' || selected) && <ModelAlsoOn model={model} />}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
