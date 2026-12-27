/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * How she looks, for this person: a few faces, all of them on request, then colour and details. Each choice is saved at once;
 * what is not chosen stays the installation's.
 */
import { useId, useState } from 'react';
import type { CSSProperties } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@librechat/client';
import type { CharacterId, FaceAccessory, FaceStyle } from '~/components/Face/ids';
import type { FaceLook } from '~/components/Face/look';
import type { VeraChange, VeraLook } from '~/data-provider';
import { ChoiceList, ToggleChip } from '~/components/TenantSettings/Choices';
import {
  ACCESSORY_NAMES,
  COLOR_NAMES,
  characterName,
} from '~/components/TenantSettings/voices/face';
import { FACE_ACCESSORIES, FACE_COLORS, WOMEN } from '~/components/Face/ids';
import { useOwnGlasses } from '~/components/Face/useOwnGlasses';
import { FACE_HUES } from '~/components/Face/hues';
import { Face } from '~/components/Face';
import SettledChoice from './SettledChoice';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The faces shown before "More faces". */
const FEW: readonly CharacterId[] = [
  'bob',
  'rossella',
  'carmen',
  'nora',
  'amira',
  'mei',
  'priya',
  'zoe',
];

/** The value of "as she starts" in a radio group: it is stored as nothing. */
const STARTING = 'starting';

export default function VeraLookSection({
  look,
  own,
  starting,
  faceStyle,
  onChange,
  onSettle,
  labelledBy,
  reset = true,
}: {
  /** What she wears now: the starting look with this person's parts over it. */
  look: FaceLook;
  own: VeraLook;
  starting: FaceLook;
  faceStyle: FaceStyle;
  onChange: (change: VeraChange, later?: boolean) => void;
  onSettle: () => void;
  /** A heading of the page's own, in place of the section's. */
  labelledBy?: string;
  /** Whether the way back to how she was set up is offered. */
  reset?: boolean;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const detailsId = useId();
  const [all, setAll] = useState(false);
  const [details, setDetails] = useState(false);
  const ownGlasses = useOwnGlasses(look.character);

  /* The one she wears is always among the few, in the last place when it is not one of them. */
  const few = FEW.includes(look.character) ? FEW : [...FEW.slice(0, -1), look.character];
  const characters: readonly CharacterId[] = all ? WOMEN : few;
  const set = (key: keyof VeraLook, value: string | boolean | null, later?: boolean) =>
    onChange({ part: 'look', key, value }, later);

  return (
    <section aria-labelledby={labelledBy ?? headingId} className="@container flex flex-col gap-3">
      {labelledBy ? null : (
        <h3 id={headingId} className="text-base font-semibold">
          {localize('com_vera_look_title')}
        </h3>
      )}
      <SettledChoice onSettle={onSettle}>
        {(walking) => (
          <ChoiceList
            variant="chips"
            label={localize('com_vera_look_faces')}
            value={look.character}
            onChange={(next) => set('character', next, walking())}
            options={characters.map((character) => ({
              value: character,
              label: characterName(character, localize),
              hideLabel: true,
              preview: (
                <Face still look={{ character }} faceStyle={faceStyle} className="size-12" />
              ),
            }))}
          />
        )}
      </SettledChoice>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          aria-expanded={all}
          onClick={() => setAll((shown) => !shown)}
        >
          {localize(all ? 'com_vera_look_fewer' : 'com_vera_look_more')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          aria-expanded={details}
          aria-controls={details ? detailsId : undefined}
          onClick={() => setDetails((shown) => !shown)}
        >
          {localize('com_vera_look_details')}
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'ml-1.5 size-4 motion-safe:transition-transform',
              details && 'rotate-180',
            )}
          />
        </Button>
        {reset && Object.keys(own).length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            onClick={() => onChange({ part: 'look', reset: true })}
          >
            {localize('com_vera_look_reset')}
          </Button>
        ) : null}
      </div>

      {details ? (
        <div id={detailsId} className="flex flex-col gap-4">
          <div>
            <p className="mb-2 text-sm font-medium">{localize('com_tenant_settings_face_color')}</p>
            <SettledChoice onSettle={onSettle}>
              {(walking) => (
                <ChoiceList
                  variant="chips"
                  label={localize('com_tenant_settings_face_color')}
                  value={own.color ?? STARTING}
                  onChange={(next) => set('color', next === STARTING ? null : next, walking())}
                  options={[
                    { value: STARTING, label: localize('com_vera_look_starting') },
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
              )}
            </SettledChoice>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">
              {localize('com_tenant_settings_face_accessory')}
            </p>
            <div className="flex flex-wrap gap-2">
              <SettledChoice onSettle={onSettle}>
                {(walking) => (
                  <ChoiceList
                    variant="chips"
                    label={localize('com_tenant_settings_face_accessory')}
                    value={own.accessory ?? STARTING}
                    onChange={(next) =>
                      set('accessory', next === STARTING ? null : next, walking())
                    }
                    options={[
                      { value: STARTING, label: localize('com_vera_look_starting') },
                      ...(['none', ...FACE_ACCESSORIES.filter((v) => v !== 'none')] as const).map(
                        (value: FaceAccessory) => ({
                          value,
                          label: localize(ACCESSORY_NAMES[value]),
                        }),
                      ),
                    ]}
                  />
                )}
              </SettledChoice>
              <ToggleChip
                label={localize('com_tenant_settings_face_glasses')}
                checked={look.glasses ?? ownGlasses}
                onChange={(on) =>
                  set('glasses', on === (starting.glasses ?? ownGlasses) ? null : on)
                }
              />
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
