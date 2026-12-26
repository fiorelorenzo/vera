import { memo, useMemo } from 'react';
import type { Agents } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { ApprovalPreview } from '@librechat/chat';
import {
  buildApprovalPreview,
  parseArguments,
  resolveEffectiveArguments,
  revealControlCharacters,
} from '@librechat/chat';
import { useApprovalContext } from '~/components/Chat/Messages/Content/ApprovalContext';
import { visible } from '~/components/Chat/Messages/Send/addresses';
import { useLocalize } from '~/hooks';

/**
 * The body of one approval card: what a paused call will run, from the exact object that will run (the arguments of the
 * interrupt, or the parsed Edit text while Edit is the active decision). Everything is a React text node built from that object.
 * A call that is a message is not drawn here: the message card draws it (`Messages/Send`).
 */

/** Characters of one long argument drawn. */
const MAX_BODY_CHARS = 100_000;

type Localize = (
  key: TranslationKeys,
  options?: Record<string | number, string | number>,
) => string;

function cutBody(body: string): { text: string; cut: boolean } {
  return body.length > MAX_BODY_CHARS
    ? { text: body.slice(0, MAX_BODY_CHARS), cut: true }
    : { text: body, cut: false };
}

function Row({
  label,
  children,
  testId,
}: {
  label: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div
      className="border-border-light grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 border-b py-1.5 last:border-b-0"
      data-testid={testId}
    >
      <dt className="text-text-secondary text-xs leading-5">{label}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

/** The size of a file as a person reads it: 293 KB, 1.4 MB. */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The files of the person's workspace a call hands to the tool: each by its name and size, which the head read from the workspace, and
 * never its bytes. The arguments below it carry only the path the model wrote.
 */
function WorkspaceFileLine({
  file,
  localize,
}: {
  file: NonNullable<Agents.ToolApprovalRequest['files']>[number];
  localize: Localize;
}) {
  if (file.unverified === true) {
    return (
      <span className="text-text-warning">
        {localize('com_ui_workspace_file_unverified', { 0: visible(file.path) })}
      </span>
    );
  }
  if (file.error != null || file.sizeBytes == null) {
    return (
      <span className="text-text-warning">
        {localize('com_ui_workspace_file_unreadable', { 0: visible(file.path) })}
      </span>
    );
  }
  return (
    <>
      {localize('com_ui_workspace_file', {
        0: visible(file.name ?? file.path),
        1: formatFileSize(file.sizeBytes),
        2: (file.sha256 ?? '').slice(0, 12),
      })}
    </>
  );
}

function WorkspaceFileRows({
  files,
  localize,
}: {
  files: NonNullable<Agents.ToolApprovalRequest['files']>;
  localize: Localize;
}) {
  return (
    <dl className="mb-2">
      <Row label={localize('com_ui_workspace_file_label')} testId="workspace-files">
        <ul className="space-y-1">
          {files.map((file) => (
            <li key={`${file.argument}:${file.path}`} className="min-w-0 break-words">
              <WorkspaceFileLine file={file} localize={localize} />
            </li>
          ))}
        </ul>
      </Row>
    </dl>
  );
}

/** A string argument longer than this is drawn in full in a block of its own, not inside the JSON. */
const LONG_ARGUMENT_CHARS = 200;

/** The top-level string arguments too long to read inside the JSON block (a script, a query, a body). */
export function longStringArguments(args: Record<string, unknown> | undefined): string[] {
  if (args == null) return [];
  return Object.keys(args).filter(
    (key) => typeof args[key] === 'string' && (args[key] as string).length > LONG_ARGUMENT_CHARS,
  );
}

/**
 * Each long string argument whole, in a monospace block that scrolls inside a box of its own height,
 * with its real line breaks. It only draws: the arguments that run are the ones of the interrupt.
 */
function LongArguments({
  args,
  keys,
  localize,
}: {
  args: Record<string, unknown>;
  keys: string[];
  localize: Localize;
}) {
  return (
    <div className="mt-2 space-y-2" data-testid="long-arguments">
      {keys.map((key) => {
        const { text, cut } = cutBody(args[key] as string);
        return (
          <div key={key}>
            <p className="text-text-secondary mb-1 font-mono text-xs [overflow-wrap:anywhere]">
              {visible(key)}
            </p>
            <pre
              tabIndex={0}
              data-testid={`long-argument-${key}`}
              className="border-border-light bg-surface-tertiary text-text-primary focus-visible:ring-ring-primary max-h-72 overflow-auto rounded-lg border p-3 font-mono text-xs break-words whitespace-pre-wrap focus-visible:ring-2 focus-visible:outline-none"
            >
              {revealControlCharacters(text)}
            </pre>
            {cut && (
              <p className="text-text-secondary mt-1 text-xs">
                {localize('com_ui_message_body_cut', { 0: MAX_BODY_CHARS })}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * What one approval card shows of its proposed arguments. It follows the edit text while Edit is
 * the active decision, so the block is always the object Continue would run; invalid edit JSON
 * hides it and the "invalid JSON" line under the controls stays.
 */
export const ArgumentsPreview = memo(function ArgumentsPreview({
  request,
  preview,
  actionId,
}: {
  request: Agents.ToolApprovalRequest;
  preview: ApprovalPreview;
  actionId: string;
}) {
  const localize = useLocalize();
  const { getDecisionDraft } = useApprovalContext();
  const draft = getDecisionDraft(actionId, request.tool_call_id);
  const active = draft?.active ?? null;
  const editText = draft?.editText ?? '';
  const effective = useMemo(
    () => resolveEffectiveArguments(request.arguments, { active, editText }),
    [request.arguments, active, editText],
  );
  const shown: ApprovalPreview = useMemo(
    () =>
      effective.edited && !effective.invalid
        ? buildApprovalPreview({ ...request, arguments: effective.arguments })
        : preview,
    [effective, request, preview],
  );
  const longArgs = useMemo(() => {
    if (effective.invalid) {
      return null;
    }
    const args = parseArguments(effective.arguments);
    const keys = longStringArguments(args);
    return args != null && keys.length > 0 ? { args, keys } : null;
  }, [effective]);
  /** The JSON block of a call with long texts names them as drawn below instead of repeating them. */
  const jsonBody = useMemo(() => {
    if (longArgs == null) return shown;
    const placeholder = localize('com_ui_argument_shown_below');
    const stripped = { ...longArgs.args };
    for (const key of longArgs.keys) stripped[key] = placeholder;
    return buildApprovalPreview({ ...request, arguments: stripped });
  }, [longArgs, shown, request, localize]);
  if (effective.invalid) {
    return (
      <p className="text-text-secondary text-xs" data-testid="preview-hidden">
        {localize('com_ui_preview_hidden_invalid_edit')}
      </p>
    );
  }
  return (
    <>
      {effective.edited && (
        <p className="text-text-secondary mb-1 text-xs" data-testid="preview-edited">
          {localize('com_ui_preview_edited')}
        </p>
      )}
      {request.files != null && request.files.length > 0 && (
        <WorkspaceFileRows files={request.files} localize={localize} />
      )}
      <pre className="border-border-light bg-surface-tertiary text-text-primary max-h-52 overflow-auto rounded-lg border p-3 font-mono text-xs break-words whitespace-pre-wrap">
        {jsonBody.body || localize('com_ui_no_arguments')}
      </pre>
      {jsonBody.truncated && (
        <p className="text-text-secondary mt-1 text-xs">{localize('com_ui_preview_truncated')}</p>
      )}
      {longArgs != null && (
        <LongArguments args={longArgs.args} keys={longArgs.keys} localize={localize} />
      )}
    </>
  );
});
