/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * "Rivedi le modifiche" (LOR-1051): everything an assignment changed on its branch, by file, in one place. A file is a row with
 * its counts that opens on its patch. The patches are git's (`useRunChanges`); when git can no longer read the branch (merged and
 * deleted, the checkout gone) the view says so and shows the edits the agent's own log recorded, which is less than the branch but never a guess.
 */
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, File as FileIcon } from 'lucide-react';
import { InlineMark } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { DiffRow, DiffView } from './TranscriptRows';
import { parsePatch, type EditedFile } from './transcriptModel';
import type { RunChangeFile, RunChanges } from './useRunChanges';

const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary';

/** A file's counts, signed, in the colours of a diff. */
function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="flex shrink-0 gap-1.5 font-mono text-xs font-medium">
      <span className="text-status-success">+{added}</span>
      <span className="text-status-error">-{removed}</span>
    </span>
  );
}

function PatchView({ file }: { file: RunChangeFile }) {
  const localize = useLocalize();
  const rows = useMemo(() => (file.patch == null ? [] : parsePatch(file.patch)), [file.patch]);
  if (file.binary || file.patch == null) {
    return (
      <p className="text-text-secondary m-0 px-3 py-2 text-xs">
        {localize(file.binary ? 'com_ui_agent_changes_binary' : 'com_ui_agent_changes_too_large')}
      </p>
    );
  }
  return (
    <div
      // A scroll region takes focus to be read without a pointer, and says what it is.
      tabIndex={0}
      role="region"
      aria-label={file.path}
      className={cn('overflow-x-auto font-mono text-xs leading-5', focusRing)}
      data-testid="run-changes-patch"
    >
      {rows.map((row, index) =>
        row.kind === 'hunk' ? (
          <div
            key={`hunk-${index}`}
            className="bg-surface-secondary text-text-secondary min-w-max px-2"
          >
            {row.text}
          </div>
        ) : (
          <DiffRow key={index} line={row} />
        ),
      )}
    </div>
  );
}

function FileRow({
  path,
  status,
  added,
  removed,
  children,
}: {
  path: string;
  status?: string;
  added: number;
  removed: number;
  children: React.ReactNode;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li
      className="border-border-light overflow-hidden rounded-md border"
      data-testid="run-changes-file"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'bg-surface-primary hover:bg-surface-hover flex w-full items-center gap-2 px-2.5 py-2 text-left text-sm',
          'motion-safe:transition-colors motion-safe:[transition-duration:var(--theme-motion-fast)]',
          focusRing,
        )}
      >
        <Chevron className="text-text-secondary size-3.5 shrink-0" aria-hidden="true" />
        <FileIcon className="text-text-secondary size-3.5 shrink-0" aria-hidden="true" />
        <span className="text-text-primary min-w-0 flex-1 truncate font-mono" title={path}>
          {path}
        </span>
        {status === 'A' && (
          <span className="text-text-secondary shrink-0 text-xs">
            {localize('com_ui_agent_file_added')}
          </span>
        )}
        {status === 'D' && (
          <span className="text-text-secondary shrink-0 text-xs">
            {localize('com_ui_agent_file_deleted')}
          </span>
        )}
        <Counts added={added} removed={removed} />
      </button>
      {open && <div className="border-border-light border-t">{children}</div>}
    </li>
  );
}

export default function RunChangesView({
  changes,
  loading,
  failed,
  logEdits,
}: {
  /** What the head read of the branch; undefined while it is being asked. */
  changes: RunChanges | undefined;
  loading: boolean;
  failed: boolean;
  /** The agent's own recorded edits, by file: the answer when git cannot read the branch. */
  logEdits: EditedFile[];
}) {
  const localize = useLocalize();
  if (loading) {
    return (
      <div
        className="text-text-secondary flex items-center gap-1.5 px-4 py-4 text-xs"
        role="status"
      >
        <InlineMark className="size-3" />
        {localize('com_ui_agent_changes_loading')}
      </div>
    );
  }
  if (failed && logEdits.length === 0) {
    return (
      <p className="text-status-error m-0 px-4 py-4 text-xs" role="alert">
        {localize('com_ui_agent_changes_error')}
      </p>
    );
  }
  const fromBranch = changes?.ok === true && changes.files.length > 0;
  if (!fromBranch && logEdits.length === 0) {
    return (
      <p className="text-text-secondary m-0 px-4 py-4 text-sm" role="status">
        {localize('com_ui_agent_changes_none')}
      </p>
    );
  }
  return (
    <div className="px-4 py-3" data-testid="run-changes" data-source={fromBranch ? 'git' : 'log'}>
      {!fromBranch && (
        <p className="text-text-secondary mt-0 mb-2 text-xs" role="note">
          {localize('com_ui_agent_changes_from_log')}
        </p>
      )}
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {fromBranch
          ? changes.files.map((file) => (
              <FileRow
                key={file.path}
                path={file.path}
                status={file.status}
                added={file.added}
                removed={file.removed}
              >
                <PatchView file={file} />
              </FileRow>
            ))
          : logEdits.map(({ path, blocks, added, removed }) => (
              <FileRow key={path} path={path} added={added} removed={removed}>
                {blocks.map((block, index) => (
                  <DiffView key={index} block={block} />
                ))}
              </FileRow>
            ))}
      </ul>
      {changes?.truncated === true && (
        <p className="text-text-secondary mt-2 mb-0 text-xs" role="note">
          {localize('com_ui_agent_changes_truncated')}
        </p>
      )}
    </div>
  );
}
