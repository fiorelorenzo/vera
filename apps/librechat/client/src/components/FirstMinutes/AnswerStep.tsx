/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The second screen: how she answers, with the example that follows each choice.
 */
import { useId } from 'react';
import type { VeraAnswerStyle, VeraChange } from '~/data-provider';
import type { FaceStyle } from '~/components/Face/ids';
import type { FaceLook } from '~/components/Face/look';
import VeraAnswerSection from '~/components/MyAgents/VeraAnswerSection';
import { useLocalize } from '~/hooks';
import Title from './Title';

export default function AnswerStep({
  answer,
  look,
  faceStyle,
  onChange,
  onSettle,
}: {
  answer: VeraAnswerStyle;
  look: FaceLook | undefined;
  faceStyle: FaceStyle;
  onChange: (change: VeraChange, later?: boolean) => void;
  onSettle: () => void;
}) {
  const localize = useLocalize();
  const headingId = useId();
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-5">
      <Title
        id={headingId}
        title={localize('com_welcome_answer_title')}
        text={localize('com_welcome_answer_text')}
      />
      <VeraAnswerSection
        labelledBy={headingId}
        reset={false}
        labels={{ length: 'com_welcome_answer_length', address: 'com_welcome_answer_address' }}
        answer={answer}
        look={look}
        faceStyle={faceStyle}
        onChange={onChange}
        onSettle={onSettle}
      />
    </div>
  );
}
