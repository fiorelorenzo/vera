/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The first agent's face as this person has it: the installation's look, and theirs over it part by part.
 */
import { useFaceConfig } from '~/components/Face';
import { parseLook, styleOf, wornBy } from '~/components/Face/look';
import type { FaceLook } from '~/components/Face/look';
import type { FaceStyle } from '~/components/Face/ids';
import type { VeraData } from '~/data-provider';

export default function useVeraFace(data: VeraData | undefined): {
  faceStyle: FaceStyle;
  /** The installation's, and `look` with this person's parts over it; neither where faces are off. */
  starting: FaceLook | undefined;
  look: FaceLook | undefined;
} {
  const config = useFaceConfig();
  const starting = data?.look
    ? (wornBy(parseLook(data.look.starting ?? undefined), true) as FaceLook)
    : undefined;
  return {
    faceStyle: styleOf(config ?? {}),
    starting,
    look: starting ? ({ ...starting, ...data?.look?.own } as FaceLook) : undefined,
  };
}
