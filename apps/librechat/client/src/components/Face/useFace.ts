/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What a surface needs to decide about the root voice's face (LOR-1011, LOR-1015): whether this person sees it, in which palette,
 * and the line it says for an expression. The face is shown only when both switches are on: the tenant's (`features.face`: no
 * `face` in the startup config means off) and the person's own (`store.showFace`, per device). Either off, the surface draws the
 * mark it drew before.
 */
import { useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import type { TFaceConfig } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { getAgentAvatarUrl, pickText } from '~/utils';
import store from '~/store';
import type { FaceExpression } from './Face';

/** The head's own plain word for each expression, in the person's language, when the tenant wrote none. */
export const FACE_LINE_KEYS: Record<FaceExpression, TranslationKeys> = {
  idle: 'com_face_line_idle',
  listening: 'com_face_line_listening',
  thinking: 'com_face_line_thinking',
  working: 'com_face_line_working',
  browsing: 'com_face_line_browsing',
  waiting: 'com_face_line_waiting',
  done: 'com_face_line_done',
  sorry: 'com_face_line_sorry',
  asleep: 'com_face_line_asleep',
};

/** The tenant's face (its palette entry and its own lines), or undefined when the tenant has the face off. */
export function useFaceConfig(): TFaceConfig | undefined {
  return useGetStartupConfig().data?.face;
}

/** The face as this person sees it: the tenant's config when both the tenant and the person have it on, else undefined. */
export function useRootFace(): TFaceConfig | undefined {
  const face = useFaceConfig();
  const show = useRecoilValue(store.showFace);
  return show ? face : undefined;
}

/** Whether this person sees the face: the tenant has it on and they have not turned it off. */
export function useFaceEnabled(): boolean {
  return useRootFace() !== undefined;
}

/**
 * The line the face says for `expression` ("Done", "Waiting for your answer"): the tenant's own words in the person's language,
 * else its words in the tenant's default language, else the head's plain word.
 */
export function useFaceLine(expression: FaceExpression): string {
  const localize = useLocalize();
  const face = useFaceConfig();
  const lang = useRecoilValue(store.lang);
  const written = face && pickText(face.words?.[expression], lang, face.default);
  return written ?? localize(FACE_LINE_KEYS[expression]);
}

/** The address of an avatar without its query (`?manual=false`), which is not part of what image it is. */
const pathOf = (url: string) => url.split('?')[0];

/**
 * The root voice as the picker's list names it: the voice a new chat opens on (`softDefault`), or the only one a tenant has. `avatars`
 * are the addresses its avatar goes by (the spec's own `iconURL`, which the sync writes once the avatar is uploaded, and the agent's
 * avatar from the voices list): a surface that is handed only an image address knows it draws the root voice's mark, not a client
 * voice's, when the address is one of them.
 */
export function useRootVoice(): { agentId?: string; avatars: string[] } | undefined {
  const list = useGetStartupConfig().data?.modelSpecs?.list;
  const agentsMap = useAgentsMapContext();
  const spec =
    list?.find((entry) => entry.softDefault === true) ?? (list?.length === 1 ? list[0] : undefined);
  const agentId = spec?.preset?.agent_id ?? undefined;
  const specIcon = spec?.iconURL;
  const agentIcon = getAgentAvatarUrl(agentId != null ? agentsMap?.[agentId] : undefined);
  return useMemo(() => {
    if (spec == null) {
      return undefined;
    }
    const avatars = [specIcon, agentIcon].flatMap((url) => (url ? [pathOf(url)] : []));
    return { agentId, avatars };
  }, [spec, agentId, specIcon, agentIcon]);
}

/** Whether `iconURL` is the root voice's own avatar, where the tenant and this person both have the face on. */
export function useIsRootAvatar(iconURL: string | null | undefined): boolean {
  const root = useRootVoice();
  const show = useFaceEnabled();
  return show && !!iconURL && root?.avatars.includes(pathOf(iconURL)) === true;
}

/** Whether `agentId` is the root voice's agent, where the tenant and this person both have the face on. */
export function useIsRootAgent(agentId: string | null | undefined): boolean {
  const root = useRootVoice();
  const show = useFaceEnabled();
  return show && !!agentId && root?.agentId === agentId;
}
