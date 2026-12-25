import { useState } from 'react';
import { ImagePlus } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { ChoiceList } from './Choices';
import { ImagePicker } from './Editors';
import { currentValue, stageImage, unstageImage, valueAt } from './ops';
import type { Staged } from './ops';
import { hueName } from './labels';
import type { Path } from './types';
import { VoiceAvatar } from './VoiceAvatar';
import type { AvatarSpec, Palette } from './VoiceAvatar';

type Props = {
  index: number;
  voiceId: string;
  /** The voice's name in the person's language: the picture's letter and its accessible name. */
  voiceName: string;
  config: Record<string, any>;
  staged: Staged;
  canWrite: boolean;
  onChange: (path: Path, value: unknown) => void;
  onFile: (updater: (staged: Staged) => Staged) => void;
  /** Inside the face editor, which already says what these choices are about. */
  headless?: boolean;
};

const KINDS = ['logo', 'glyph', 'initial'] as const;

/**
 * A voice's picture, as the person sees it everywhere: what it shows (the logo or image they upload, a drawn mark, the first letter),
 * one colour from the installation's palette by its name, and a live preview of the result before anything is saved. An image is
 * validated here (type, size, pixels), kept until the person saves, then stored in the tenant's `brand/avatars` folder; the voice's
 * picture is drawn from it and uploaded to the voice's agent when the change is applied. A voice that wears a face
 * (`voices/FaceEditor.tsx`) has none of these chosen until one is picked.
 */
export function AvatarEditor({
  index,
  voiceId,
  voiceName,
  config,
  staged,
  canWrite,
  onChange,
  onFile,
  headless = false,
}: Props) {
  const localize = useLocalize();
  const path: Path = ['voices', index, 'avatar'];
  const avatar = (currentValue(config, staged, path) ?? {}) as AvatarSpec;
  const original = valueAt(config, path) as AvatarSpec | undefined;
  const palette = currentValue(config, staged, ['brand', 'palette']) as Palette | undefined;
  const hues = Object.keys(palette ?? {});
  const hue = avatar.hue ?? original?.hue ?? hues[0] ?? '';

  // An image chosen for this voice and not saved yet, else the one it has: what "a logo" means when the person comes back to it.
  const stagedLogo = Object.keys(staged.images).find((file) =>
    file.startsWith(`brand/avatars/${voiceId}.`),
  );
  const knownLogo = avatar.logo || stagedLogo || original?.logo || '';
  // "An image" picked while the voice has none: shown as the choice, staged only once an image is chosen (a logo kind with no file would be refused).
  const [asksForImage, setAskForImage] = useState(false);
  const written = avatar.kind === 'character' ? undefined : (avatar.kind ?? 'initial');
  const kind = asksForImage && !avatar.logo ? 'logo' : written;

  const set = (next: AvatarSpec) => onChange(path, next);
  const dropStagedImage = () => {
    if (stagedLogo) onFile((s) => unstageImage(s, stagedLogo));
  };

  const pickKind = (next: string) => {
    if (next === 'logo') {
      if (knownLogo) {
        set({ kind: 'logo', logo: knownLogo, hue });
        setAskForImage(false);
      } else {
        setAskForImage(true);
      }
      return;
    }
    setAskForImage(false);
    if (next === 'glyph') set({ kind: 'glyph', glyph: 'check', hue });
    else set({ kind: 'initial', hue });
    dropStagedImage();
  };

  const previews: Record<(typeof KINDS)[number], JSX.Element> = {
    logo: knownLogo ? (
      <VoiceAvatar
        spec={{ kind: 'logo', logo: knownLogo, hue }}
        palette={palette}
        name={voiceName}
        staged={staged}
        decorative
      />
    ) : (
      <span
        aria-hidden="true"
        className="border-border-medium text-text-secondary flex h-12 w-12 items-center justify-center rounded-full border border-dashed"
      >
        <ImagePlus className="h-5 w-5" />
      </span>
    ),
    glyph: (
      <VoiceAvatar
        spec={{ kind: 'glyph', glyph: 'check', hue }}
        palette={palette}
        name={voiceName}
        decorative
      />
    ),
    initial: (
      <VoiceAvatar spec={{ kind: 'initial', hue }} palette={palette} name={voiceName} decorative />
    ),
  };

  const file = knownLogo.split('/').pop() ?? '';
  let imageLine = localize('com_tenant_settings_avatar_image_none');
  if (stagedLogo) {
    imageLine = localize('com_tenant_settings_avatar_image_new', {
      file: stagedLogo.split('/').pop() ?? '',
    });
  } else if (file) {
    imageLine = localize('com_tenant_settings_avatar_image_current', { file });
  }

  return (
    <div className="flex flex-col gap-4 py-3">
      {headless ? null : (
        <div className="min-w-0">
          <h4 className="text-sm font-medium">{localize('com_tenant_settings_avatar')}</h4>
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_avatar_help')}
          </p>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium">{localize('com_tenant_settings_avatar_kind')}</p>
        <ChoiceList
          label={localize('com_tenant_settings_avatar_kind')}
          value={kind}
          disabled={!canWrite}
          onChange={pickKind}
          options={KINDS.map((value) => ({
            value,
            label: localize(`com_tenant_settings_avatar_kind_${value}`),
            hint: localize(`com_tenant_settings_avatar_kind_${value}_hint`),
            preview: previews[value],
          }))}
        />
      </div>

      {kind === 'logo' ? (
        <div className="border-border-light flex flex-col gap-2 rounded-lg border p-3">
          <p className="text-sm">{imageLine}</p>
          <ImagePicker
            folder="brand/avatars"
            name={voiceId}
            disabled={!canWrite}
            label={localize(
              knownLogo
                ? 'com_tenant_settings_avatar_image_replace'
                : 'com_tenant_settings_image_choose',
            )}
            onPicked={(pickedPath, image) => {
              onFile((s) => stageImage(s, pickedPath, image));
              set({ kind: 'logo', logo: pickedPath, hue });
              setAskForImage(false);
            }}
          />
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_image_rules')}
          </p>
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_avatar_applies')}
          </p>
        </div>
      ) : null}

      {kind !== undefined && hues.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">{localize('com_tenant_settings_avatar_hue')}</p>
          <ChoiceList
            variant="chips"
            label={localize('com_tenant_settings_avatar_hue')}
            value={hue}
            disabled={!canWrite}
            onChange={(next) =>
              set({
                ...(kind === 'logo' && !avatar.logo ? { kind: 'initial' } : avatar),
                hue: next,
              })
            }
            options={hues.map((value) => ({
              value,
              label: hueName(value),
              preview: <Swatch name={value} palette={palette} />,
            }))}
          />
        </div>
      ) : null}
    </div>
  );
}

/** A palette entry as a small disc: its surface, its ring and a dot of its ink, in the theme in use. */
function Swatch({ name, palette }: { name: string; palette: Palette | undefined }) {
  return (
    <VoiceAvatar
      spec={{ kind: 'glyph', glyph: 'check', hue: name }}
      palette={palette}
      name={hueName(name)}
      size="sm"
      className="h-7 w-7"
      decorative
    />
  );
}
