import { useMemo } from 'react';
import { useModelGroups } from '~/components/Chat/Input/ModelChoice/useModelChoice';
import { labelForRef } from '~/components/Chat/Input/ModelChoice/modelChoice';

/**
 * LOR-1055: the model that wrote this answer, beside the voice's name in its header, so a regenerated answer says which model wrote it
 * and its first sibling does not. Mounted only for an answer that carries a model, so no other row reads the model list.
 */
export default function AnswerModelName({ modelRef }: { modelRef: string }) {
  const { choices } = useModelGroups();
  const label = useMemo(() => labelForRef(choices, modelRef), [choices, modelRef]);
  return (
    <span
      data-testid="answer-model"
      className="text-text-secondary min-w-0 truncate text-xs font-normal"
    >
      <span aria-hidden="true">{'\u00b7 '}</span>
      {label}
    </span>
  );
}
