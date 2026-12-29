/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * What a surface needs to decide about a voice's face: whether this person sees faces, which voice an avatar is, what that voice
 * looks like, and the line the root voice says for an expression. Faces are shown only when both switches are on: the tenant's
 * (`features.face`: no `face` in the startup config means off) and the person's own (`store.showFace`, per device). Either off,
 * every surface draws what it drew before.
 */
import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import type { TFaceConfig } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { getAgentAvatarUrl, pickText } from '~/utils';
import { pendingFacesAtom, withPendingFace } from './pending';
import store from '~/store';
import type { FaceExpression, FaceStyle } from './ids';
import { lookOf, styleOf } from './look';
import type { FaceLook } from './look';

/** The words the tenant may write, and the head's own when it wrote none. */
const LINE_KEYS = {
  idle: 'com_face_line_idle',
  listening: 'com_face_line_listening',
  thinking: 'com_face_line_thinking',
  working: 'com_face_line_working',
  browsing: 'com_face_line_browsing',
  waiting: 'com_face_line_waiting',
  done: 'com_face_line_done',
  sorry: 'com_face_line_sorry',
  asleep: 'com_face_line_asleep',
} satisfies Partial<Record<FaceExpression, TranslationKeys>>;

type LineName = keyof typeof LINE_KEYS;

/** Which of those words a gesture says. */
const LINE_OF: Partial<Record<FaceExpression, LineName>> = {
  talking: 'thinking',
  secret: 'waiting',
  travelling: 'browsing',
  hello: 'idle',
  morning: 'idle',
  night: 'idle',
};

const lineName = (expression: FaceExpression): LineName =>
  expression in LINE_KEYS ? (expression as LineName) : (LINE_OF[expression] ?? 'working');

/** The tenant's face config, with what a Save still unanswered changes, or undefined when the tenant has the face off. */
export function useFaceConfig(): TFaceConfig | undefined {
  const face = useGetStartupConfig().data?.face;
  const pending = useAtomValue(pendingFacesAtom);
  return useMemo(() => face && pending.reduce(withPendingFace, face), [face, pending]);
}

/** The faces as this person sees them: the config when both the tenant and the person have it on, else undefined. */
export function useShownFace(): TFaceConfig | undefined {
  const face = useFaceConfig();
  const show = useRecoilValue(store.showFace);
  return show ? face : undefined;
}

/**
 * The line the root voice says for `expression` ("Done", "Waiting for your answer"): the tenant's own words in the person's
 * language, else its words in the tenant's default language, else the head's plain word.
 */
export function useFaceLine(expression: FaceExpression): string {
  const localize = useLocalize();
  const face = useFaceConfig();
  const lang = useRecoilValue(store.lang);
  const name = lineName(expression);
  const written = face && pickText(face.words?.[name], lang, face.default);
  return written ?? localize(LINE_KEYS[name]);
}

/** The address of an avatar without its query (`?manual=false`), which is not part of what image it is. */
const pathOf = (url: string) => url.split('?')[0];

/** What a surface knows of the voice it draws. */
export interface VoiceRef {
  voiceId?: string | null;
  agentId?: string | null;
  iconURL?: string | null;
}

/**
 * The voice of the picker a surface draws, by whichever of its spec's name, its agent or its avatar's address the surface knows.
 * `id` is the spec's name, which the looks are keyed by; the root voice is the one a new chat opens on (`softDefault`), or the
 * only one a tenant has.
 */
function useVoice({ voiceId, agentId, iconURL }: VoiceRef) {
  const list = useGetStartupConfig().data?.modelSpecs?.list;
  const agentsMap = useAgentsMapContext();
  const root =
    list?.find((entry) => entry.softDefault === true) ?? (list?.length === 1 ? list[0] : undefined);
  const path = iconURL ? pathOf(iconURL) : undefined;
  const spec = list?.find((entry) => {
    if (voiceId) {
      return entry.name === voiceId;
    }
    const own = entry.preset?.agent_id;
    if (agentId && own === agentId) {
      return true;
    }
    if (path == null) {
      return false;
    }
    const avatar = getAgentAvatarUrl(own != null ? agentsMap?.[own] : undefined);
    return (
      (entry.iconURL != null && pathOf(entry.iconURL) === path) ||
      (!!avatar && pathOf(avatar) === path)
    );
  });
  return spec && { id: spec.name, label: spec.label, isRoot: spec === root };
}

export interface VoiceFace {
  look: FaceLook;
  faceStyle: FaceStyle;
  /** The voice's name in the picker. */
  label: string;
}

/**
 * How the voice a surface draws looks, or undefined when it keeps its image: faces off, not a voice, or a voice with no character
 * the head draws (the root voice always has one).
 */
export function useVoiceLook(ref: VoiceRef): VoiceFace | undefined {
  const face = useShownFace();
  const voice = useVoice(ref);
  if (face == null || voice == null) {
    return undefined;
  }
  const look = lookOf(face, voice.id, voice.isRoot);
  return look && { look, faceStyle: styleOf(face), label: voice.label };
}

/** Whether `agentId` is the root voice's agent, faces on or off. */
export function useIsRootVoice(agentId: string | null | undefined): boolean {
  const voice = useVoice({ agentId });
  return !!agentId && voice?.isRoot === true;
}

/** Whether `agentId` is the root voice's agent, where the tenant and this person both have faces on. */
export function useIsRootAgent(agentId: string | null | undefined): boolean {
  const face = useShownFace();
  const voice = useVoice({ agentId });
  return face != null && !!agentId && voice?.isRoot === true;
}
