import { Input, Textarea } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { SettingRow } from './ui';
import { currentValue } from './ops';
import type { Staged } from './ops';
import type { Localized, Path } from './types';

const LANGS = ['en', 'it'] as const;

type Props = {
  id: string;
  label: string;
  help?: string;
  path: Path;
  config: unknown;
  staged: Staged;
  onChange: (path: Path, value: unknown) => void;
  multiline?: boolean;
  disabled?: boolean;
  /** An inline problem, in words, shown under the control while the person has typed something that would be refused. */
  problem?: string | null;
};

/** A text setting drawn the way a person thinks of it: one box, or one box per language when the configuration keeps one per language. */
export function TextRow({
  id,
  label,
  help,
  path,
  config,
  staged,
  onChange,
  multiline,
  disabled,
  problem,
}: Props) {
  const localize = useLocalize();
  const value = currentValue(config, staged, path);
  const dirty = JSON.stringify(path) in staged.edits;
  const perLanguage = value !== null && typeof value === 'object';
  const texts: Localized = perLanguage ? (value as Localized) : {};
  const control = (
    controlId: string,
    text: string,
    set: (next: string) => void,
    ariaLabel?: string,
  ) =>
    multiline ? (
      <Textarea
        id={controlId}
        rows={3}
        aria-label={ariaLabel}
        aria-describedby={help ? `${id}-help` : undefined}
        className="border-border-medium bg-surface-secondary rounded-lg border"
        value={text}
        disabled={disabled}
        onChange={(e) => set(e.target.value)}
      />
    ) : (
      <Input
        id={controlId}
        aria-label={ariaLabel}
        aria-describedby={help ? `${id}-help` : undefined}
        className="border-border-medium bg-surface-secondary h-11 rounded-lg border"
        value={text}
        disabled={disabled}
        onChange={(e) => set(e.target.value)}
      />
    );

  return (
    <SettingRow
      label={label}
      htmlFor={perLanguage ? `${id}-en` : id}
      help={help}
      helpId={`${id}-help`}
      dirty={dirty}
      problem={problem}
    >
      {perLanguage ? (
        <div className="flex flex-col gap-2">
          {LANGS.map((lang) => (
            <div key={lang} className="flex items-start gap-2">
              <span
                className="text-text-secondary w-24 shrink-0 pt-3 text-xs"
                id={`${id}-${lang}-l`}
              >
                {localize(`com_tenant_settings_lang_${lang}`)}
              </span>
              <div className="min-w-0 flex-1">
                {control(
                  `${id}-${lang}`,
                  texts[lang] ?? '',
                  (next) => onChange(path, { ...texts, [lang]: next }),
                  `${label} (${localize(`com_tenant_settings_lang_${lang}`)})`,
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        control(id, typeof value === 'string' ? value : '', (next) => onChange(path, next))
      )}
    </SettingRow>
  );
}
