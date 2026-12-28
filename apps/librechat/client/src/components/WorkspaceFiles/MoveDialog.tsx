import { useId, useState } from 'react';
import { Button, Input } from '@librechat/client';
import { ChoiceList } from '~/components/TenantSettings/Choices';
import { StepDialog } from '~/components/TenantSettings/ui';
import useAgentNames from '~/hooks/Config/useAgentNames';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { joinPath, nameOf, parentOf, shownPath } from './paths';
import { errorCode } from './useWorkspaceFiles';
import type { WorkspaceEntry } from './types';

const MAX_SEGMENT = 200;

/** The subfolder the person typed as clean names, or null when one is not allowed (a parent step, a backslash, a control character, too long). */
export function cleanSubfolder(value: string): string[] | null {
  const names = value
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part !== '' && part !== '.');
  const bad = names.some(
    // eslint-disable-next-line no-control-regex
    (part) => part === '..' || part.length > MAX_SEGMENT || /[\\\u0000-\u001f\u007f]/.test(part),
  );
  return bad || names.length > 6 ? null : names;
}

const MOVE_ERROR: Partial<Record<string, TranslationKeys>> = {
  WORKSPACE_TAKEN: 'com_workspace_move_taken',
  WORKSPACE_BUSY: 'com_workspace_error_busy',
  WORKSPACE_NOT_FOUND: 'com_workspace_move_gone',
};

/**
 * Where a file or a folder goes, among the voices' folders: the voice, then, when the person wants one, a subfolder of it (created if it is not there). It starts on the
 * first other voice with the file's own subfolder, so a move between voices keeps the structure. The head refuses a name already taken at the destination and the
 * dialog says so; nothing is overwritten.
 */
export default function MoveDialog({
  entry,
  from,
  voices,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  entry: WorkspaceEntry;
  /** The entry's whole path, from the voice's name. */
  from: string;
  voices: string[];
  busy: boolean;
  error: unknown;
  onConfirm: (to: string) => void;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const subId = useId();
  const [currentVoice, ...currentNames] = parentOf(from).split('/');
  const agentName = useAgentNames(voices);
  const folders = [...voices].sort((a, b) =>
    agentName(a).localeCompare(agentName(b), undefined, { numeric: true, sensitivity: 'base' }),
  );
  const [voice, setVoice] = useState(
    () => voices.find((name) => name !== currentVoice) ?? currentVoice,
  );
  const [sub, setSub] = useState(currentNames.join('/'));
  const names = cleanSubfolder(sub);
  const to = names === null ? null : joinPath([voice, ...names].join('/'), nameOf(from));
  const same = to === from;
  const code = error == null ? undefined : errorCode(error);
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={localize('com_workspace_move_title')}
      stepTitle={localize('com_workspace_move_body', { name: entry.name })}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            loading={busy}
            disabled={to === null || same || busy}
            data-testid="files-move-confirm"
            onClick={() => to !== null && onConfirm(to)}
          >
            {localize('com_workspace_move_confirm')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <span id={`${subId}-voice`} className="text-sm font-medium">
          {localize('com_workspace_move_folder')}
        </span>
        <ChoiceList
          variant="chips"
          label={localize('com_workspace_move_folder')}
          labelledBy={`${subId}-voice`}
          options={folders.map((name) => ({ value: name, label: agentName(name) }))}
          value={voice}
          onChange={setVoice}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={subId} className="text-sm font-medium">
          {localize('com_workspace_move_subfolder')}
        </label>
        <Input
          id={subId}
          value={sub}
          dir="auto"
          maxLength={400}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={`${subId}-hint`}
          aria-invalid={names === null}
          data-testid="files-move-subfolder"
          onChange={(event) => setSub(event.target.value)}
        />
        <p id={`${subId}-hint`} className="text-text-secondary text-xs">
          {localize('com_workspace_move_subfolder_hint')}
        </p>
      </div>
      {to !== null ? (
        <p className="text-text-secondary text-xs break-all" data-testid="files-move-target">
          {shownPath(to, agentName)}
        </p>
      ) : null}
      {names === null ? (
        <p role="alert" className="text-status-error text-sm">
          {localize('com_workspace_move_bad_subfolder')}
        </p>
      ) : null}
      {same ? (
        <p className="text-text-secondary text-sm">{localize('com_workspace_move_same')}</p>
      ) : null}
      {error != null ? (
        <p role="alert" data-testid="files-move-error" className="text-status-error text-sm">
          {localize(MOVE_ERROR[code ?? ''] ?? 'com_workspace_move_failed')}
        </p>
      ) : null}
    </StepDialog>
  );
}
