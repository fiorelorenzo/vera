import { useCallback } from 'react';
import type { ProjectPageEntry } from '~/data-provider';
import { isOwnVoice } from '~/components/Nav/Favorites/voiceFavorites';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import useLang from '~/hooks/useLang';
import { formatWhen } from '~/utils/format';

/** How the page says who changed something, and when: "you", a voice's name, a machine or an address. */
export default function useWho() {
  const localize = useLocalize();
  const lang = useLang();
  const { user } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();

  const voiceName = useCallback(
    (voice: string): string => {
      const spec = startupConfig?.modelSpecs?.list.find(
        (candidate) => startupConfig.projectVoices?.[candidate.preset?.agent_id ?? ''] === voice,
      );
      /* An agent of a person's own that is not the reader's, or is gone, is named to nobody: its id says nothing. */
      return spec?.label ?? (isOwnVoice(voice) ? localize('com_ui_personal_agent') : voice);
    },
    [localize, startupConfig],
  );

  const who = useCallback(
    (
      change: { actor: ProjectPageEntry['actor']; voice: string | null; author: string | null },
      /** A name on its own (a row) rather than inside a sentence, which Italian spells differently. */
      alone = false,
    ) => {
      if (change.actor === 'voice' && change.voice) {
        return voiceName(change.voice);
      }
      if (change.actor === 'person' && change.author === user?.email) {
        return localize(alone ? 'com_ui_project_you_alone' : 'com_ui_project_you');
      }
      return change.author ?? '';
    },
    [localize, user?.email, voiceName],
  );

  const when = useCallback((at: string) => formatWhen(at, lang), [lang]);

  return { who, when, voiceName };
}
