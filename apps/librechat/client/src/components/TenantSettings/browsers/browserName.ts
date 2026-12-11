import type { BrowserProfile } from '../useBrowsers';

/**
 * What a person sees as a browser's name (LOR-844): the name they gave it, else the browser panel's name for it in their language, else
 * its id. The id (`chat`) never changes and is what voices and connectors refer to; this is only the display.
 */
export function browserName(
  profile: Pick<BrowserProfile, 'name' | 'label' | 'mountLabel'>,
  lang: string,
): string {
  const language = lang.toLowerCase().startsWith('it') ? 'it' : 'en';
  return profile.label || profile.mountLabel?.[language] || profile.mountLabel?.en || profile.name;
}
