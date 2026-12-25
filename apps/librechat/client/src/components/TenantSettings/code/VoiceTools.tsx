import { useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Block, Callout, Checklist, card } from '../ui';
import { problemText } from '../useTenantSettings';
import { useCodeWrite } from './useCodeAdmin';

type Voice = { id: string; label?: string; name?: string; servers?: string[] };

/** Which voices can say where the cards are and draft new ones. Working a card does not depend on it. */
export default function VoiceTools({
  voices,
  onJob,
}: {
  voices: Voice[];
  onJob: (id: string) => void;
}) {
  const localize = useLocalize();
  const stored = voices.filter((voice) => voice.servers?.includes('code')).map(({ id }) => id);
  const [chosen, setChosen] = useState<string[] | null>(null);
  const value = chosen ?? stored;
  const save = useCodeWrite<{ voices: string[] }>('voices', onJob);
  const changed = [...value].sort().join() !== [...stored].sort().join();
  return (
    <Block
      title={localize('com_tenant_settings_code_voices')}
      help={localize('com_tenant_settings_code_voices_help')}
    >
      <div className={card}>
        <Checklist
          legend={localize('com_tenant_settings_code_voices_legend')}
          options={voices.map((voice) => ({
            value: voice.id,
            label: voice.label ?? voice.name ?? voice.id,
          }))}
          value={value}
          onChange={setChosen}
        />
      </div>
      {save.error ? (
        <Callout tone="error" icon className="mt-2">
          {problemText(save.error)}
        </Callout>
      ) : null}
      {changed ? (
        <div className="mt-2 flex justify-end">
          <Button
            variant="submit"
            className="min-h-11"
            disabled={save.isLoading}
            onClick={() => save.mutate({ voices: value }, { onSuccess: () => setChosen(null) })}
          >
            {localize('com_tenant_settings_save')}
          </Button>
        </div>
      ) : null}
    </Block>
  );
}
