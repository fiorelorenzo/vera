/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * A voice's face on its page: the faces by group (the main voice takes only the women's), colour, accessories and glasses, the
 * drawing style all the voices share, and a preview that moves, can be tried in each state and shows the face as the sidebar and
 * an answer will. Only the preview moves: every face of the grid is a still picture. A choice is staged like any other setting and
 * saved by the page's one Save.
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Face } from '~/components/Face';
import type { FaceRef } from '~/components/Face';
import {
  CREATURES,
  FACE_ACCESSORIES,
  FACE_COLORS,
  FACE_STYLES,
  MEN,
  WOMEN,
} from '~/components/Face/ids';
import type {
  CharacterId,
  FaceAccessory,
  FaceColor,
  FaceExpression,
  FaceStyle,
} from '~/components/Face/ids';
import { FACE_HUES } from '~/components/Face/hues';
import { loadRig, loadedRig } from '~/components/Face/loadRig';
import type { FaceLook } from '~/components/Face/look';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { AvatarEditor } from '../AvatarEditor';
import { ChoiceList, Segmented, ToggleChip } from '../Choices';
import { currentValue, unstageImage } from '../ops';
import { VoiceAvatar } from '../VoiceAvatar';
import type { AvatarSpec, Palette } from '../VoiceAvatar';
import type { AreaProps } from '../areas/types';
import type { Path } from '../types';
import {
  ACCESSORY_NAMES,
  COLOR_NAMES,
  FACE_STYLE_PATH,
  STYLE_NAMES,
  characterName,
  faceStyleOf,
  rootIndex,
  voiceFace,
} from './face';

type Group = 'women' | 'men' | 'creatures' | 'logo';

const GROUPS: Record<Group, readonly CharacterId[]> = {
  women: WOMEN,
  men: MEN,
  creatures: CREATURES,
  logo: [],
};

const GROUP_NAMES: Record<Group, TranslationKeys> = {
  women: 'com_tenant_settings_face_group_women',
  men: 'com_tenant_settings_face_group_men',
  creatures: 'com_tenant_settings_face_group_creatures',
  logo: 'com_tenant_settings_face_group_logo',
};

const groupOf = (character: string | undefined): Group => {
  if (character === undefined) {
    return 'logo';
  }
  return (['women', 'men', 'creatures'] as const).find((group) =>
    (GROUPS[group] as readonly string[]).includes(character),
  )!;
};

/** The states the preview can be tried in. */
const STATES: ReadonlyArray<[FaceExpression, TranslationKeys]> = [
  ['idle', 'com_tenant_settings_face_state_idle'],
  ['mail', 'com_tenant_settings_face_state_mail'],
  ['calendar', 'com_tenant_settings_face_state_calendar'],
  ['sending', 'com_tenant_settings_face_state_sending'],
  ['waiting', 'com_tenant_settings_face_state_waiting'],
  ['done', 'com_tenant_settings_face_state_done'],
];

/** A radio group's value for "the character's own", which the file says by saying nothing. */
const OWN = 'own';

/** Whether the drawing gives the character glasses of its own, once the drawing is here. */
function useOwnGlasses(character: CharacterId | undefined): boolean {
  const [rig, setRig] = useState(loadedRig);
  useEffect(() => {
    if (!rig) {
      loadRig().then(setRig, () => undefined);
    }
  }, [rig]);
  return character !== undefined && rig?.wearsGlasses(character) === true;
}

export function FaceEditor({
  index,
  voiceName,
  p,
}: {
  index: number;
  voiceName: string;
  p: AreaProps;
}) {
  const localize = useLocalize();
  const config = p.state.config;
  const path: Path = ['voices', index, 'avatar'];
  const avatar = (currentValue(config, p.staged, path) ?? {}) as AvatarSpec & {
    character?: string;
  };
  const isRoot = index === rootIndex(config, p.staged);
  const worn = voiceFace(config, p.staged, index);
  const look = worn?.look;
  const faceStyle = faceStyleOf(config, p.staged);
  const palette = currentValue(config, p.staged, ['brand', 'palette']) as Palette | undefined;
  const chosen = avatar.kind === 'character' ? avatar.character : look?.character;
  const [browsed, setBrowsed] = useState<Group>(() => groupOf(chosen));
  const group = isRoot ? 'women' : browsed;
  const [state, setState] = useState<FaceExpression>('idle');
  const big = useRef<FaceRef>(null);
  const ownGlasses = useOwnGlasses(look?.character);
  const refused =
    isRoot &&
    avatar.kind === 'character' &&
    !(WOMEN as readonly string[]).includes(avatar.character ?? '');

  const wear = ({ character, color, accessory, glasses }: FaceLook) => {
    /* A picture chosen for this voice and not saved yet has nothing to point at once the voice wears a face. */
    const image = Object.keys(p.staged.images).find((file) =>
      file.startsWith(`brand/avatars/${String(config.voices[index].id)}.`),
    );
    if (image) {
      p.onFile((staged) => unstageImage(staged, image));
    }
    p.onChange(path, {
      kind: 'character',
      character,
      ...(color !== undefined && { color }),
      ...(accessory !== undefined && { accessory }),
      ...(glasses !== undefined && { glasses }),
    });
    big.current?.poke();
  };

  const setStyle = (next: string) => {
    /* The default, where the file names no style, is no change. */
    const unwritten = currentValue(config, { ...p.staged, edits: {} }, FACE_STYLE_PATH);
    p.onChange(
      FACE_STYLE_PATH,
      next === FACE_STYLES[0] && unwritten === undefined ? undefined : (next as FaceStyle),
    );
    big.current?.poke();
  };

  const tile = (character: CharacterId) => ({
    value: character,
    label: characterName(character, localize),
    preview: <Face still look={{ character }} faceStyle={faceStyle} className="size-20" />,
  });

  const small = (size: string, expression: FaceExpression) =>
    worn ? (
      <Face
        still
        look={worn.look}
        faceStyle={worn.faceStyle}
        expression={expression}
        className={`shrink-0 ${size}`}
      />
    ) : (
      <VoiceAvatar
        spec={avatar}
        palette={palette}
        name={voiceName}
        staged={p.staged}
        size="sm"
        className={size}
        decorative
      />
    );

  const sectionTitle = 'mb-2 text-sm font-medium';

  return (
    <div className="@container py-3" data-testid="face-editor">
      <div className="grid grid-cols-1 gap-6 @2xl:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-6 @2xl:col-span-2">
          <div className="@container flex flex-col gap-3">
            {isRoot ? null : (
              <Segmented
                label={localize('com_tenant_settings_face_group')}
                value={group}
                onChange={(next) => setBrowsed(next as Group)}
                options={(Object.keys(GROUPS) as Group[]).map((value) => ({
                  value,
                  label: localize(GROUP_NAMES[value]),
                }))}
              />
            )}
            {refused ? (
              <p role="alert" className="text-status-error text-sm">
                {localize('com_tenant_settings_face_root_refused')}
              </p>
            ) : null}
            {group === 'logo' ? (
              <AvatarEditor
                index={index}
                voiceId={String(config.voices[index].id)}
                voiceName={voiceName}
                config={config}
                staged={p.staged}
                canWrite={p.canWrite}
                onChange={p.onChange}
                onFile={p.onFile}
                headless
              />
            ) : (
              <ChoiceList
                key={group}
                variant="tiles"
                label={localize('com_tenant_settings_face_characters')}
                value={chosen}
                disabled={!p.canWrite}
                onChange={(next) => wear({ character: next as CharacterId })}
                options={GROUPS[group].map(tile)}
              />
            )}
          </div>

          {look && group !== 'logo' ? (
            <div>
              <p className={sectionTitle}>{localize('com_tenant_settings_face_color')}</p>
              <ChoiceList
                variant="swatches"
                label={localize('com_tenant_settings_face_color')}
                value={look.color ?? OWN}
                disabled={!p.canWrite}
                onChange={(next) =>
                  wear({ ...look, color: next === OWN ? undefined : (next as FaceColor) })
                }
                options={[
                  { value: OWN, label: localize('com_tenant_settings_face_color_own') },
                  ...FACE_COLORS.map((color) => ({
                    value: color,
                    label: localize(COLOR_NAMES[color]),
                    hideLabel: true,
                    preview: (
                      <span
                        aria-hidden="true"
                        className="size-6 rounded-full bg-(--swatch)"
                        style={{ '--swatch': FACE_HUES[color][2] } as CSSProperties}
                      />
                    ),
                  })),
                ]}
              />
            </div>
          ) : null}

          <div>
            <p className={sectionTitle}>{localize('com_tenant_settings_face_style')}</p>
            <ChoiceList
              variant="chips"
              label={localize('com_tenant_settings_face_style')}
              value={faceStyle}
              disabled={!p.canWrite}
              onChange={setStyle}
              options={FACE_STYLES.map((value) => ({
                value,
                label: localize(STYLE_NAMES[value]),
              }))}
            />
          </div>

          {look && group !== 'logo' ? (
            <div>
              <p className={sectionTitle}>{localize('com_tenant_settings_face_accessory')}</p>
              <div className="flex flex-wrap gap-2">
                <ChoiceList
                  variant="chips"
                  label={localize('com_tenant_settings_face_accessory')}
                  value={look.accessory ?? OWN}
                  disabled={!p.canWrite}
                  onChange={(next) =>
                    wear({
                      ...look,
                      accessory: next === OWN ? undefined : (next as FaceAccessory),
                    })
                  }
                  options={[
                    { value: OWN, label: localize('com_tenant_settings_face_accessory_own') },
                    ...[
                      'none' as const,
                      ...FACE_ACCESSORIES.filter((value) => value !== 'none'),
                    ].map((value) => ({ value, label: localize(ACCESSORY_NAMES[value]) })),
                  ]}
                />
                <ToggleChip
                  label={localize('com_tenant_settings_face_glasses')}
                  checked={look.glasses ?? ownGlasses}
                  disabled={!p.canWrite}
                  onChange={(on) => wear({ ...look, glasses: on === ownGlasses ? undefined : on })}
                />
              </div>
            </div>
          ) : null}
        </div>

        <section
          aria-label={localize('com_tenant_settings_face_preview')}
          className="border-border-light order-first flex flex-col self-start overflow-hidden rounded-lg border @2xl:sticky @2xl:top-2 @2xl:order-none"
        >
          <div className="flex flex-col items-center gap-3 p-4">
            {worn ? (
              <button
                type="button"
                aria-label={localize('com_face_tap', { 0: voiceName })}
                className="focus-visible:outline-text-primary rounded-full focus-visible:outline focus-visible:outline-2"
                onClick={() => big.current?.poke()}
              >
                <Face
                  ref={big}
                  look={worn.look}
                  faceStyle={worn.faceStyle}
                  expression={state}
                  className="size-48"
                />
              </button>
            ) : (
              <VoiceAvatar
                spec={avatar}
                palette={palette}
                name={voiceName}
                staged={p.staged}
                size="lg"
                className="size-40 text-6xl"
                decorative
              />
            )}
            <p className="text-lg font-semibold">{voiceName}</p>
            {worn ? (
              <ChoiceList
                variant="chips"
                label={localize('com_tenant_settings_face_try')}
                value={state}
                onChange={(next) => setState(next as FaceExpression)}
                options={STATES.map(([value, label]) => ({ value, label: localize(label) }))}
              />
            ) : (
              <p className="text-text-secondary text-center text-xs">
                {localize('com_tenant_settings_face_mark_still')}
              </p>
            )}
          </div>
          <div className="border-border-light flex flex-col gap-2 border-t p-3">
            <p className="text-text-secondary text-xs">
              {localize('com_tenant_settings_face_in_sidebar')}
            </p>
            <div
              className="bg-surface-secondary flex items-center gap-2 rounded-lg px-2 py-2"
              data-testid="face-in-sidebar"
            >
              {small('size-6', 'working')}
              <span className="min-w-0 truncate text-sm">{voiceName}</span>
            </div>
            <p className="text-text-secondary mt-2 text-xs">
              {localize('com_tenant_settings_face_in_answer')}
            </p>
            <div className="flex items-start gap-3" data-testid="face-in-answer">
              {small('size-9', 'idle')}
              <p className="min-w-0 text-sm">{localize('com_tenant_settings_face_sample')}</p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
