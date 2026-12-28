import { useId, useMemo } from 'react';
import { Dropdown, Label } from '@librechat/client';
import { useGetStartupConfig } from '~/data-provider';
import useFirstAgentName from '~/hooks/Config/useFirstAgentName';
import { useLocalize } from '~/hooks';

type ProjectVoiceFieldProps = {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
};

/**
 * TENANT-ONLY: the agent a project is bound to, the one beside the first agent that reads and writes its pages. Offered only where
 * projects keep pages and there is such an agent: `projectVoices` leaves the first one out, since it reaches every project.
 */
export default function ProjectVoiceField({ value, onChange, disabled }: ProjectVoiceFieldProps) {
  const localize = useLocalize();
  const labelId = useId();
  const name = useFirstAgentName();
  const { data: startupConfig } = useGetStartupConfig();
  const agents = startupConfig?.projectVoices;
  const specs = startupConfig?.modelSpecs?.list;
  const options = useMemo(() => {
    const voices = new Map<string, string>();
    for (const spec of specs ?? []) {
      const voice = agents?.[spec.preset?.agent_id ?? ''];
      if (voice) {
        voices.set(voice, spec.label);
      }
    }
    return [...voices].map(([voice, label]) => ({ value: voice, label }));
  }, [agents, specs]);

  if (options.length === 0) {
    return null;
  }
  return (
    <div className="space-y-2">
      <Label id={labelId} className="text-sm font-medium">
        {localize('com_ui_project_voice')}
      </Label>
      <Dropdown
        value={value ?? ''}
        onChange={(next) => onChange(next === '' ? null : next)}
        options={[
          { value: '', label: localize('com_ui_project_voice_none', { name }) },
          ...options,
        ]}
        disabled={disabled}
        variant="field"
        sameWidth
        aria-labelledby={labelId}
      />
    </div>
  );
}
