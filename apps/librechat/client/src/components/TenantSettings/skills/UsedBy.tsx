import type { ReactNode } from 'react';
import { Bot, Terminal } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import type { SkillOrigin, ProductGroup } from './origin';

const ORIGIN_KEY: Record<SkillOrigin, TranslationKeys> = {
  product: 'com_tenant_settings_skills_origin_product',
  team: 'com_tenant_settings_skills_origin_team',
  learned: 'com_tenant_settings_skills_origin_learned',
  personal: 'com_tenant_settings_skills_origin_personal',
};

const GROUP_KEY: Record<ProductGroup, TranslationKeys> = {
  shared: 'com_tenant_settings_skills_group_shared',
  head: 'com_tenant_settings_skills_group_head',
  worker: 'com_tenant_settings_skills_group_worker',
};

/** Neutral by design (LOR-727): where a skill comes from is not a state, so the tag carries no hue. */
const TAG = 'rounded-md bg-surface-tertiary px-1.5 py-0.5 text-xs text-text-secondary';

/** The skill's origin as a small tag, a product skill adding its group in words ("for voices and agents"). */
export function OriginTag({ origin, group }: { origin: SkillOrigin; group?: ProductGroup | null }) {
  const localize = useLocalize();
  return (
    <span className={TAG}>
      {localize(ORIGIN_KEY[origin])}
      {origin === 'product' && group ? ` · ${localize(GROUP_KEY[group])}` : ''}
    </span>
  );
}

function Mark({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border',
        on
          ? 'border-text-primary bg-text-primary text-surface-primary'
          : 'border-border-medium text-text-secondary bg-transparent opacity-50',
      )}
    >
      {children}
    </span>
  );
}

/**
 * The Used by pair: a mark for the voices (the bot) and one for the coding agents (the terminal), always both drawn in the same
 * order and place, filled when the skill reaches that reader and outlined and dim when it does not, then the words, so colour
 * and fill are never the only signal.
 */
export function UsedBy({
  voices,
  agents,
  voiceNames,
  className,
}: {
  voices: boolean;
  agents: boolean;
  /** The voices a voice-only skill is limited to, when it is not all of them. */
  voiceNames?: string[] | null;
  className?: string;
}) {
  const localize = useLocalize();
  let words: string;
  if (voices && agents) {
    words = localize('com_tenant_settings_skills_used_both');
  } else if (voices) {
    words =
      voiceNames && voiceNames.length > 0
        ? localize('com_tenant_settings_skills_used_voices_named', { names: voiceNames.join(', ') })
        : localize('com_tenant_settings_skills_used_voices');
  } else if (agents) {
    words = localize('com_tenant_settings_skills_used_agents');
  } else {
    words = localize('com_tenant_settings_skills_used_none');
  }
  return (
    <span className={cn('text-text-secondary inline-flex items-center gap-1.5 text-xs', className)}>
      <Mark on={voices}>
        <Bot className="h-3.5 w-3.5" />
      </Mark>
      <Mark on={agents}>
        <Terminal className="h-3.5 w-3.5" />
      </Mark>
      <span>{words}</span>
    </span>
  );
}
