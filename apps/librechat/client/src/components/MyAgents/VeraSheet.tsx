/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The person's own version of the first agent: how she looks, how she answers and what she uses. Each change is saved as soon
 * as it is made, with the short note the person's own settings use, and put back when the head refuses it.
 */
import { useToastContext } from '@librechat/client';
import type { TModelSpec } from 'librechat-data-provider';
import type { VeraData } from '~/data-provider';
import type { FaceLook } from '~/components/Face/look';
import { parseLook, styleOf, wornBy } from '~/components/Face/look';
import VeraServicesSection from './VeraServicesSection';
import VeraAnswerSection from './VeraAnswerSection';
import VeraLookSection from './VeraLookSection';
import { useFaceConfig } from '~/components/Face';
import { useVeraSave } from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { Face } from '~/components/Face';
import { useLocalize } from '~/hooks';
import StartChatButton from './StartChatButton';
import AgentFace from './AgentFace';

export default function VeraSheet({ spec, data }: { spec: TModelSpec; data: VeraData }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const config = useFaceConfig();
  const faceStyle = styleOf(config ?? {});
  const { save, flush } = useVeraSave({
    onSaved: () => showToast({ message: localize('com_settings_saved'), status: 'success' }),
    onFailed: () =>
      showToast({
        message: localize('com_ui_error_updating_preferences'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      }),
  });

  const starting =
    data.look && (wornBy(parseLook(data.look.starting ?? undefined), true) as FaceLook);
  const look: FaceLook | undefined =
    starting && data.look ? ({ ...starting, ...data.look.own } as FaceLook) : undefined;

  return (
    <div className="flex flex-col gap-8" data-testid="vera-sheet">
      <div className="flex items-center gap-3">
        {look ? (
          <Face still look={look} faceStyle={faceStyle} className="size-16 shrink-0" />
        ) : (
          <AgentFace spec={spec} className="size-16" />
        )}
        {/* On a phone the page's header is her name already. */}
        <h2
          data-sheet-heading=""
          tabIndex={-1}
          className="min-w-0 text-xl font-semibold tracking-tight max-md:sr-only"
        >
          {spec.label}
        </h2>
        <StartChatButton spec={spec} className="ml-auto" />
      </div>
      {look && starting && data.look ? (
        <VeraLookSection
          look={look}
          own={data.look.own}
          starting={starting}
          faceStyle={faceStyle}
          onChange={save}
          onSettle={flush}
        />
      ) : null}
      <VeraAnswerSection
        answer={data.answer}
        look={look}
        faceStyle={faceStyle}
        onChange={save}
        onSettle={flush}
      />
      <VeraServicesSection services={data.services} off={data.off} onChange={save} />
    </div>
  );
}
