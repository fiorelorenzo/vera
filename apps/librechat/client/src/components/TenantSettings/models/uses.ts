import { useLocalize } from '~/hooks';
import { voiceLabel } from '../labels';
import { roleNameOf, whoKind } from './grants';
import type { Use } from './ops';
import { HOLDER_NAME, SERVICE_USE, holderName } from './services';

/** What a list of uses reads as ("Vera, the titles"): the voices by name, the rest by what they are for. */
export function useWords(config: Record<string, any>, lang: string): (uses: Use[]) => string {
  const t = useLocalize();
  return (uses) =>
    uses
      .map((use) => {
        if (use.kind === 'voice') {
          const voice = (config.voices ?? []).find(
            (v: Record<string, any>) => String(v.id) === use.voice,
          );
          return voice ? voiceLabel(voice, lang) : use.voice;
        }
        if (use.kind === 'chat') return t('com_tenant_settings_models_use_chat');
        if (use.kind === 'memory') return t('com_tenant_settings_models_use_memory');
        if (use.kind === 'browser') return t('com_tenant_settings_models_use_browser');
        if (use.kind === 'reading') return t('com_tenant_settings_models_use_reading');
        if (use.kind === 'desktop') return t('com_tenant_settings_models_use_desktop');
        if (use.kind === 'schedules') return t('com_tenant_settings_models_use_schedules');
        return t(SERVICE_USE[use.id]);
      })
      .join(', ');
}

/**
 * Who an account or a key is given to, as a person reads it (a grant's `who`): an internal service by its name (never `service:research`),
 * a role by its name with a "role" hint, the built-in member role as "Everyone else", anyone else as their email.
 */
export function useHolderName(): (holder: string) => string {
  const t = useLocalize();
  return (holder) => {
    if (whoKind(holder) === 'role') {
      const name = roleNameOf(holder);
      return name === 'member'
        ? t('com_tenant_settings_models_roles_member')
        : t('com_tenant_settings_pool_who_role', { name });
    }
    return holderName(holder, (id) => t(HOLDER_NAME[id]));
  };
}
