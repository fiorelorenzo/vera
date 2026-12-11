import { useState } from 'react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { MIN_CONTRAST, contrast, currentValue, isHex } from './ops';
import type { Staged } from './ops';
import type { Path } from './types';

const PARTS = ['fg', 'bg', 'ring'] as const;
const NEW_ENTRY = {
  fg: '#1f2937',
  bg: '#f3f4f6',
  ring: '#9ca3af',
  dark: { fg: '#f3f4f6', bg: '#1f2937', ring: '#6b7280' },
};

function Swatch({
  id,
  label,
  path,
  config,
  staged,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  path: Path;
  config: unknown;
  staged: Staged;
  disabled: boolean;
  onChange: (path: Path, value: unknown) => void;
}) {
  const value = currentValue(config, staged, path);
  const text = typeof value === 'string' ? value : '';
  return (
    <div className="flex items-center gap-2">
      <input
        type="color"
        aria-label={label}
        className="border-border-light h-10 w-10 shrink-0 cursor-pointer rounded-md border bg-transparent"
        value={isHex(text) ? text.toLowerCase() : '#000000'}
        disabled={disabled}
        onChange={(e) => onChange(path, e.target.value)}
      />
      <Input
        id={id}
        aria-label={label}
        className="bg-surface-secondary h-10 w-28 rounded-lg font-mono text-xs"
        value={text}
        maxLength={7}
        disabled={disabled}
        onChange={(e) => onChange(path, e.target.value)}
      />
    </div>
  );
}

/** What the ratio of one ink on its surface says, in words, live as the colours change. */
function Ratio({ ratio }: { ratio: number | null }) {
  const localize = useLocalize();
  if (ratio === null) {
    return (
      <span className="text-status-error text-xs">
        {localize('com_tenant_settings_palette_hex')}
      </span>
    );
  }
  const ok = ratio >= MIN_CONTRAST;
  return (
    <span
      className={`text-xs font-medium ${ok ? 'text-status-success' : 'text-status-error'}`}
      data-testid="contrast"
    >
      {ratio.toFixed(2)}:1{' '}
      {ok
        ? localize('com_tenant_settings_palette_ok')
        : localize('com_tenant_settings_palette_low', { min: MIN_CONTRAST })}
    </span>
  );
}

function Preview({ fg, bg, ring }: { fg: unknown; bg: unknown; ring: unknown }) {
  const safe = (v: unknown) => (isHex(v) ? v : 'transparent');
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-10 w-10 items-center justify-center rounded-lg border text-lg font-semibold"
      style={{ color: safe(fg), backgroundColor: safe(bg), borderColor: safe(ring) }}
    >
      A
    </span>
  );
}

/** The palette: each named hue's ink, surface and ring for the light and the dark theme, with the 4.5:1 check shown live. */
export function PaletteEditor({
  config,
  staged,
  canWrite,
  onChange,
}: {
  config: Record<string, any>;
  staged: Staged;
  canWrite: boolean;
  onChange: (path: Path, value: unknown) => void;
}) {
  const localize = useLocalize();
  const [name, setName] = useState('');
  const palette = (currentValue(config, staged, ['brand', 'palette']) ?? {}) as Record<
    string,
    unknown
  >;
  const names = Object.keys(palette);
  const nameOk = /^[a-z][a-z0-9-]{1,29}$/.test(name) && !names.includes(name);
  const at = (hue: string, theme: 'light' | 'dark', part: string): Path =>
    theme === 'dark' ? ['brand', 'palette', hue, 'dark', part] : ['brand', 'palette', hue, part];

  return (
    <div className="flex flex-col gap-4">
      {names.map((hue) => (
        <section key={hue} aria-label={hue} className="border-border-light rounded-lg border p-4">
          <h3 className="mb-2 text-sm font-semibold">{hue}</h3>
          {(['light', 'dark'] as const).map((theme) => {
            const get = (part: string) => currentValue(config, staged, at(hue, theme, part));
            return (
              <div key={theme} className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
                <Preview fg={get('fg')} bg={get('bg')} ring={get('ring')} />
                <span className="text-text-secondary w-12 text-xs">
                  {localize(
                    theme === 'dark'
                      ? 'com_tenant_settings_palette_dark'
                      : 'com_tenant_settings_palette_light',
                  )}
                </span>
                {PARTS.map((part) => (
                  <Swatch
                    key={part}
                    id={`pal-${hue}-${theme}-${part}`}
                    label={`${hue} ${theme} ${part}`}
                    path={at(hue, theme, part)}
                    config={config}
                    staged={staged}
                    disabled={!canWrite}
                    onChange={onChange}
                  />
                ))}
                <Ratio ratio={contrast(get('fg'), get('bg'))} />
              </div>
            );
          })}
        </section>
      ))}
      {canWrite ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            onChange(['brand', 'palette', name], NEW_ENTRY);
            setName('');
          }}
        >
          <Input
            aria-label={localize('com_tenant_settings_palette_new')}
            placeholder={localize('com_tenant_settings_palette_new')}
            className="border-border-medium bg-surface-secondary h-11 w-56 rounded-lg border"
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase())}
          />
          <Button type="submit" variant="outline" className="min-h-11" disabled={!nameOk}>
            {localize('com_tenant_settings_add')}
          </Button>
        </form>
      ) : null}
    </div>
  );
}
