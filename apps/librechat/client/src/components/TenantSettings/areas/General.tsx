import { Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Segmented } from '../Choices';
import { Field } from '../Fields';
import { PaletteEditor } from '../PaletteEditor';
import { TextFileEditor } from '../Editors';
import { TextRow } from '../TextRow';
import { accentInUse, currentValue, isHex } from '../ops';
import { nodeAt } from '../labels';
import {
  AreaIntro,
  Block,
  CONTROL,
  Callout,
  Checklist,
  Disclosure,
  ENTER,
  SettingRow,
  card,
} from '../ui';
import type { Path } from '../types';
import type { AreaProps } from './types';

const LANGUAGES = ['en', 'it'] as const;

/**
 * The language the head opens in for someone with no choice of their own, as one of the two the control offers. The tenant file names it as a tag
 * (`it-IT`), which is not the control's code (`it`), so the tag is read by its language; where the tenant names none the first language it supports is
 * the one it opens in, and English where it names neither (what the head ships first).
 */
export function effectiveDefaultLanguage(
  named: unknown,
  supported: readonly string[],
): (typeof LANGUAGES)[number] {
  const asCode = (tag: unknown) => {
    const base = typeof tag === 'string' ? tag.split(/[-_]/)[0].toLowerCase() : '';
    return LANGUAGES.find((code) => code === base);
  };
  return asCode(named) ?? supported.map(asCode).find((code) => code !== undefined) ?? 'en';
}

/** Raw fields kept for specialists, behind "Advanced": the schema draws them with its own labels. */
const ADVANCED: Path[] = [
  ['persona', 'pronoun'],
  ['brand', 'pwa', 'description'],
  ['brand', 'pwa', 'themeColor'],
  ['brand', 'pwa', 'backgroundColor'],
  ['brand', 'pwa', 'themeColorDark'],
  ['brand', 'pwa', 'backgroundColorDark'],
  ['brand', 'theme', 'accentHover'],
  ['brand', 'theme', 'dark', 'accent'],
  ['brand', 'theme', 'dark', 'accentHover'],
];

const LEGAL: Array<{
  key: 'privacy' | 'terms';
  title: 'com_tenant_settings_legal_privacy' | 'com_tenant_settings_legal_terms';
}> = [
  { key: 'privacy', title: 'com_tenant_settings_legal_privacy' },
  { key: 'terms', title: 'com_tenant_settings_legal_terms' },
];

/** Why an address typed as the help link would be refused, in words, or null while it is fine or empty. */
export function linkProblem(value: unknown): 'com_tenant_settings_general_link_bad' | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? null
      : 'com_tenant_settings_general_link_bad';
  } catch {
    return 'com_tenant_settings_general_link_bad';
  }
}

export default function General(p: AreaProps) {
  const localize = useLocalize();
  const config = p.state.config;
  const get = (path: Path) => currentValue(config, p.staged, path);
  const legal = (config.legal ?? {}) as Record<string, string | Record<string, string>>;
  const accentPath: Path = ['brand', 'theme', 'accent'];
  const accent = get(accentPath);
  const accentText = typeof accent === 'string' ? accent : '';
  // With no accent set the field is empty, but the swatch and the hint show the colour the head really draws with.
  const inUse = accentInUse();
  const supported = (get(['locale', 'supported']) as string[] | undefined) ?? [];
  const row = (
    id: string,
    path: Path,
    label: string,
    help?: string,
    extra: { multiline?: boolean; problem?: string | null } = {},
  ) => (
    <TextRow
      id={id}
      label={label}
      help={help}
      path={path}
      config={config}
      staged={p.staged}
      onChange={p.onChange}
      disabled={!p.canWrite}
      {...extra}
    />
  );
  const link = linkProblem(get(['helpUrl']));
  const defaultLanguage = effectiveDefaultLanguage(get(['locale', 'default']), supported);

  return (
    <div className={ENTER}>
      <AreaIntro
        title={localize('com_tenant_settings_area_general')}
        text={localize('com_tenant_settings_general_intro')}
      />
      {!p.canWrite ? (
        <Callout tone="warn" className="mb-4">
          {localize('com_tenant_settings_read_only')}
        </Callout>
      ) : null}
      <Callout className="mb-6">{localize('com_tenant_settings_general_rebuild')}</Callout>

      <Block
        title={localize('com_tenant_settings_general_identity')}
        help={localize('com_tenant_settings_general_identity_help')}
      >
        <div className={card}>
          {row(
            'g-persona-name',
            ['persona', 'name'],
            localize('com_tenant_settings_general_persona_name'),
            localize('com_tenant_settings_general_persona_name_help'),
          )}
          {row(
            'g-persona-desc',
            ['persona', 'description'],
            localize('com_tenant_settings_general_persona_desc'),
            localize('com_tenant_settings_general_persona_desc_help'),
            { multiline: true },
          )}
          {row(
            'g-owner',
            ['owner', 'name'],
            localize('com_tenant_settings_general_owner'),
            localize('com_tenant_settings_general_owner_help'),
          )}
        </div>
      </Block>

      <Block
        title={localize('com_tenant_settings_general_look')}
        help={localize('com_tenant_settings_general_look_help')}
      >
        <div className={card}>
          {row(
            'g-app-name',
            ['brand', 'pwa', 'name'],
            localize('com_tenant_settings_general_app_name'),
            localize('com_tenant_settings_general_app_name_help'),
          )}
          {row(
            'g-app-short',
            ['brand', 'pwa', 'shortName'],
            localize('com_tenant_settings_general_app_short'),
            localize('com_tenant_settings_general_app_short_help'),
          )}
          <SettingRow
            label={localize('com_tenant_settings_general_accent')}
            htmlFor="g-accent"
            help={localize('com_tenant_settings_general_accent_help')}
            problem={
              accentText !== '' && !isHex(accentText)
                ? localize('com_tenant_settings_palette_hex')
                : null
            }
          >
            <div className="flex items-center gap-2">
              <input
                type="color"
                aria-label={localize('com_tenant_settings_general_accent')}
                className="border-border-light h-11 w-11 shrink-0 cursor-pointer rounded-lg border bg-transparent"
                value={isHex(accentText) ? accentText.toLowerCase() : (inUse ?? '#000000')}
                disabled={!p.canWrite}
                onChange={(e) => p.onChange(accentPath, e.target.value)}
              />
              <Input
                id="g-accent"
                className={`${CONTROL} w-32 font-mono text-sm`}
                value={accentText}
                placeholder={inUse ?? undefined}
                maxLength={7}
                disabled={!p.canWrite}
                onChange={(e) => p.onChange(accentPath, e.target.value)}
              />
            </div>
          </SettingRow>
          {row(
            'g-welcome',
            ['welcome'],
            localize('com_tenant_settings_general_welcome'),
            localize('com_tenant_settings_general_welcome_help'),
            { multiline: true },
          )}
          {row(
            'g-footer',
            ['footer'],
            localize('com_tenant_settings_general_footer'),
            localize('com_tenant_settings_general_footer_help'),
          )}
          {row(
            'g-help',
            ['helpUrl'],
            localize('com_tenant_settings_general_help_link'),
            localize('com_tenant_settings_general_help_link_help'),
            { problem: link ? localize(link) : null },
          )}
        </div>
      </Block>

      <Block
        title={localize('com_tenant_settings_general_language')}
        help={localize('com_tenant_settings_general_language_help')}
      >
        <div className={card}>
          <SettingRow
            label={localize('com_tenant_settings_general_language_default')}
            labelId="g-language-default"
          >
            <Segmented
              label={localize('com_tenant_settings_general_language_default')}
              labelledBy="g-language-default"
              value={defaultLanguage}
              disabled={!p.canWrite}
              onChange={(code) => p.onChange(['locale', 'default'], code)}
              options={LANGUAGES.filter(
                (code) =>
                  supported.length === 0 || supported.includes(code) || code === defaultLanguage,
              ).map((code) => ({
                value: code,
                label: localize(`com_tenant_settings_lang_${code}`),
              }))}
            />
          </SettingRow>
          <Checklist
            legend={localize('com_tenant_settings_general_language_supported')}
            options={LANGUAGES.map((code) => ({
              value: code,
              label: localize(`com_tenant_settings_lang_${code}`),
            }))}
            value={supported}
            disabled={!p.canWrite}
            onChange={(next) => p.onChange(['locale', 'supported'], next)}
          />
        </div>
      </Block>

      <Block
        title={localize('com_tenant_settings_general_legal')}
        help={localize('com_tenant_settings_general_legal_help')}
      >
        <div className="flex flex-col gap-4">
          {LEGAL.flatMap(({ key, title }) => {
            const value = legal[key];
            const files = typeof value === 'string' ? [value] : Object.values(value ?? {});
            return files.map((file) => (
              <TextFileEditor
                key={file}
                file={file}
                title={localize(title)}
                staged={p.staged}
                canWrite={p.canWrite}
                onFile={p.onFile}
              />
            ));
          })}
        </div>
      </Block>

      <Disclosure>
        <div className="divide-border-light divide-y">
          {ADVANCED.map((path) => (
            <Field
              key={path.join('.')}
              id={`a-${path.join('-')}`}
              node={nodeAt(p.schema, path)}
              path={path}
              config={config}
              staged={p.staged}
              lang={p.lang}
              onChange={p.onChange}
            />
          ))}
        </div>
        <section aria-label={localize('com_tenant_settings_palette')} className="py-3">
          <h3 className="text-sm font-semibold">{localize('com_tenant_settings_palette')}</h3>
          <p className="text-text-secondary mt-0.5 mb-2 text-xs">
            {localize('com_tenant_settings_general_palette_help')}
          </p>
          <PaletteEditor
            config={config}
            staged={p.staged}
            canWrite={p.canWrite}
            onChange={p.onChange}
          />
        </section>
      </Disclosure>
    </div>
  );
}
