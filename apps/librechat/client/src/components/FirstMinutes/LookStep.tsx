/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The first screen: how she looks, with her face large and alive beside the choice.
 */
import { useId } from 'react';
import type { FaceStyle } from '~/components/Face/ids';
import type { FaceLook } from '~/components/Face/look';
import type { VeraChange, VeraLook } from '~/data-provider';
import VeraLookSection from '~/components/MyAgents/VeraLookSection';
import { Face } from '~/components/Face';
import { useLocalize } from '~/hooks';
import Title from './Title';

export default function LookStep({
  name,
  look,
  own,
  starting,
  faceStyle,
  onChange,
  onSettle,
}: {
  /** The person's first name, when there is one. */
  name: string | undefined;
  look: FaceLook;
  own: VeraLook;
  starting: FaceLook;
  faceStyle: FaceStyle;
  onChange: (change: VeraChange, later?: boolean) => void;
  onSettle: () => void;
}) {
  const localize = useLocalize();
  const headingId = useId();
  return (
    <div className="flex flex-col items-center gap-5 md:flex-row md:justify-center md:gap-14">
      <Face look={look} faceStyle={faceStyle} className="size-32 shrink-0 md:size-60" />
      <div className="flex w-full max-w-sm min-w-0 flex-col gap-5">
        <Title
          id={headingId}
          className="text-center md:text-left"
          title={
            name
              ? localize('com_welcome_greeting', { 0: name })
              : localize('com_welcome_greeting_anyone')
          }
          text={localize('com_welcome_look_question')}
        />
        <VeraLookSection
          labelledBy={headingId}
          reset={false}
          look={look}
          own={own}
          starting={starting}
          faceStyle={faceStyle}
          onChange={onChange}
          onSettle={onSettle}
        />
      </div>
    </div>
  );
}
