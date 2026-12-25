import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { AreaIntro, Callout, ENTER, card } from '../ui';
import { problemText, useSaveChange } from '../useTenantSettings';
import type { AreaProps } from '../areas/types';
import type { ChangeRequest } from '../types';

const POINTS = ['card', 'machines', 'publish'] as const;

/** Vera Code while it is off: what it is, and the one button that turns it on. */
export default function Activate(p: AreaProps) {
  const localize = useLocalize();
  const save = useSaveChange();
  const features = (p.state.config.features ?? {}) as Record<string, boolean>;
  const turnOn = () => {
    const ops: ChangeRequest['ops'] = [{ op: 'set', path: ['features', 'code'], value: true }];
    /* A run asks its questions on the phone, which is Escalation's: without it no project can be worked. */
    if (features.escalation !== true) {
      ops.push({ op: 'set', path: ['features', 'escalation'], value: true });
    }
    save.mutate(
      { ops, expectedRevision: p.state.revision },
      { onSuccess: (result) => result.job && p.onJob(result.job.id) },
    );
  };
  return (
    <div className={ENTER}>
      <AreaIntro
        title={localize('com_tenant_settings_area_code')}
        text={localize('com_tenant_settings_area_code_text')}
      />
      <ul className={card}>
        {POINTS.map((point) => (
          <li key={point} className="py-3">
            <p className="text-sm font-medium">
              {localize(`com_tenant_settings_code_off_${point}`)}
            </p>
            <p className="text-text-secondary text-xs">
              {localize(`com_tenant_settings_code_off_${point}_text`)}
            </p>
          </li>
        ))}
      </ul>
      {save.error ? (
        <Callout tone="error" icon className="mt-3">
          {problemText(save.error)}
        </Callout>
      ) : null}
      {p.canWrite ? (
        <div className="mt-4 flex flex-col items-end gap-2">
          <Button
            variant="submit"
            className="min-h-11"
            disabled={save.isLoading || save.isSuccess}
            onClick={turnOn}
          >
            {localize('com_tenant_settings_code_turn_on')}
          </Button>
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_code_turn_on_help')}
          </p>
        </div>
      ) : null}
    </div>
  );
}
