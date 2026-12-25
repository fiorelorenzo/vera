import { useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Block, Callout, Checklist, card } from '../ui';
import { problemText } from '../useTenantSettings';
import { useCodeWrite } from './useCodeAdmin';

type Voice = { id: string; label?: string; name?: string; servers?: string[] };
type Server = { name?: string; auth?: { ref?: string } };

/** Which voices can say where the cards are and draft new ones. Working a card does not depend on it. */
export default function VoiceTools({
  voices,
  servers,
  onJob,
}: {
  voices: Voice[];
  servers: Server[];
  onJob: (id: string) => void;
}) {
  const localize = useLocalize();
  /* `code` is Vera Code's only when it signs with its key: a person may have named a connector of their own so. */
  const named = servers.find((server) => server.name === 'code');
  const theirs = named != null && named.auth?.ref !== 'CODE_API_KEY';
  const stored = theirs
    ? []
    : voices.filter((voice) => voice.servers?.includes('code')).map(({ id }) => id);
  const [chosen, setChosen] = useState<string[] | null>(null);
  const value = chosen ?? stored;
  const save = useCodeWrite<{ voices: string[] }>('voices', onJob);
  const changed = [...value].sort().join() !== [...stored].sort().join();
  return (
    <Block
      title={localize('com_tenant_settings_code_voices')}
      help={localize('com_tenant_settings_code_voices_help')}
    >
      {theirs ? (
        <Callout tone="warn" icon>
          {localize('com_tenant_settings_code_voices_taken')}
        </Callout>
      ) : (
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
      )}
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
