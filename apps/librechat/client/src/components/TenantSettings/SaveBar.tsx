import type { ReactNode } from 'react';
import { RotateCw } from 'lucide-react';
import { Button, Textarea } from '@librechat/client';
import { PAGE_FRAME } from '~/components/PageShell';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { ChangeSummary } from './ChangeSummary';
import { reachOf } from './reach';
import type { RestartClass } from './reach';
import { barCount } from './ops';
import type { Staged } from './ops';
import type { BackupsAnswer } from './useBackups';
import type { SchemaNode } from './types';
import { SAVE } from './ui';

/** What saving does for each restart class, in words (the bar's line, and the last step of a dialog that applies at once). */
export const RESTART_TEXT: Record<RestartClass, TranslationKeys> = {
  live: 'com_tenant_settings_bar_restart_live',
  sync: 'com_tenant_settings_bar_restart_sync',
  service: 'com_tenant_settings_bar_restart_service',
  render: 'com_tenant_settings_bar_restart_render',
  rebuild: 'com_tenant_settings_bar_restart_rebuild',
};

/**
 * The one bar every area stages into. It says how many changes wait and, before the person saves, what saving does: whether the assistant
 * restarts and for whom the change counts, read from the schema's own restart classes. A change that restarts nothing and reaches only the
 * person is never staged, so everything in the bar is something saving has to be a decision about.
 */
export function SaveBar({
  staged,
  config,
  schema,
  lang,
  backup,
  canWrite,
  blocked,
  saving,
  error,
  reviewing,
  onReview,
  note,
  onNote,
  onSave,
  onDiscard,
}: {
  staged: Staged;
  config: Record<string, any> | undefined;
  schema: SchemaNode | undefined;
  lang: string;
  /** What the service holds for the Backup area, so the review can show it before and after. */
  backup: BackupsAnswer | undefined;
  canWrite: boolean;
  /** Something staged cannot be saved as it is (a palette below the contrast floor); the reason is in `error`. */
  blocked: boolean;
  saving: boolean;
  error: ReactNode;
  reviewing: boolean;
  onReview: () => void;
  note: string;
  onNote: (note: string) => void;
  onSave: () => void;
  onDiscard: () => void;
}) {
  const localize = useLocalize();
  const count = barCount(staged);
  const reach = reachOf(staged, config, schema, lang);
  const restarts = reach.restart !== 'live';
  const who = (() => {
    if (reach.everyone) return localize('com_tenant_settings_bar_who_everyone');
    const roles = reach.roles.join(', ');
    const voices = reach.voices.join(', ');
    if (roles && voices) return localize('com_tenant_settings_bar_who_both', { roles, voices });
    return roles
      ? localize('com_tenant_settings_bar_who_roles', { roles })
      : localize('com_tenant_settings_bar_who_voices', { voices });
  })();
  return (
    <div
      data-testid="save-bar"
      className="border-border-light bg-presentation motion-safe:animate-in motion-safe:slide-in-from-bottom-2 z-20 border-t py-3 motion-safe:duration-200"
    >
      <div className={cn(PAGE_FRAME, 'flex flex-col gap-2')}>
        <div aria-live="polite" className="flex flex-col gap-0.5">
          <p className="text-sm font-medium">
            {localize(
              count === 1 ? 'com_tenant_settings_staged_one' : 'com_tenant_settings_staged_other',
              { count },
            )}
          </p>
          <p
            data-testid="save-bar-restart"
            className="text-text-secondary flex items-start gap-1.5 text-xs"
          >
            {restarts ? (
              <RotateCw aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            ) : null}
            <span>{localize(RESTART_TEXT[reach.restart])}</span>
          </p>
          <p data-testid="save-bar-who" className="text-text-secondary text-xs">
            {who}
          </p>
        </div>
        {reviewing ? (
          <>
            <ChangeSummary
              staged={staged}
              config={config}
              schema={schema}
              lang={lang}
              backup={backup}
            />
            <Textarea
              rows={2}
              aria-label={localize('com_tenant_settings_note')}
              placeholder={localize('com_tenant_settings_note')}
              className="bg-surface-secondary rounded-lg"
              value={note}
              onChange={(e) => onNote(e.target.value)}
            />
          </>
        ) : null}
        {error}
        <div className="flex gap-2">
          {!reviewing ? (
            <Button variant="outline" className="min-h-11" onClick={onReview}>
              {localize('com_tenant_settings_review')}
            </Button>
          ) : null}
          <Button
            loading={saving}
            disabled={!canWrite || blocked}
            className={SAVE}
            onClick={onSave}
          >
            {localize(
              restarts ? 'com_tenant_settings_bar_save_restart' : 'com_tenant_settings_save',
            )}
          </Button>
          <Button variant="outline" className="min-h-11" onClick={onDiscard}>
            {localize('com_tenant_settings_discard')}
          </Button>
        </div>
      </div>
    </div>
  );
}
