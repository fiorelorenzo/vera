import { useLocalize } from '~/hooks';
import { describePath } from './labels';
import { STYLE_NAMES, avatarWords } from './voices/face';
import { styleOf } from '~/components/Face/look';
import { lineDiff, pathText, showValue, valueAt } from './ops';
import type { Staged } from './ops';
import { backupDirText } from './ops';
import { refLabel } from './models/ops';
import type { BackupSchedule, BackupsAnswer } from './useBackups';
import type { Path, SchemaNode } from './types';
import { formatWeekday } from '~/utils';

const TONE = {
  add: 'bg-status-success-subtle text-status-success',
  del: 'bg-status-error-subtle text-status-error',
  same: 'text-text-secondary',
} as const;
const MARK = { add: '+ ', del: '- ', same: '  ' } as const;

/** Only the changed lines of a diff and one line of context around them, so a long prompt reviews in a glance. */
function trimmed(lines: ReturnType<typeof lineDiff>) {
  const changed = (i: number) => lines[i] !== undefined && lines[i].type !== 'same';
  const keep = lines.map((_, i) => changed(i) || changed(i - 1) || changed(i + 1));
  return lines.filter((_, i) => keep[i]);
}

/** The review: each staged setting as before and after, each text file as a line diff, each image by name. */
export function ChangeSummary({
  staged,
  config,
  schema,
  lang,
  backup,
}: {
  staged: Staged;
  config: Record<string, any> | undefined;
  schema?: SchemaNode;
  lang: string;
  /** What the service holds for Backup, the before of a staged folder or schedule. */
  backup?: BackupsAnswer;
}) {
  const localize = useLocalize();
  const sayDir = (dir: string | null | undefined) =>
    dir ? dir : localize('com_tenant_settings_bar_backup_default_dir');
  const saySchedule = ({ every, at, weekday, keep }: BackupSchedule) => {
    if (every === 'off') return localize('com_tenant_settings_bar_backup_every_off', { keep });
    if (every === 'day') return localize('com_tenant_settings_bar_backup_every_day', { at, keep });
    return localize('com_tenant_settings_bar_backup_every_week', {
      weekday: formatWeekday(weekday, lang),
      at,
      keep,
    });
  };
  const backupRows: Array<{ key: string; label: string; before: string; after: string }> = [];
  if (backup && staged.backup?.dir !== undefined) {
    backupRows.push({
      key: 'dir',
      label: localize('com_tenant_settings_bar_backup_dir'),
      before: sayDir(backupDirText(backup)),
      after: sayDir(staged.backup.dir),
    });
  }
  if (backup && staged.backup?.schedule !== undefined) {
    backupRows.push({
      key: 'schedule',
      label: localize('com_tenant_settings_bar_backup_schedule'),
      before: saySchedule(backup.schedule),
      after: saySchedule(staged.backup.schedule),
    });
  }
  /** A value in words: a switch is On or Off, a list its items, nothing is "nothing". */
  const say = (value: unknown): string => {
    if (typeof value === 'boolean') {
      return localize(value ? 'com_tenant_settings_on' : 'com_tenant_settings_off');
    }
    if (value === undefined || value === null || value === '')
      return localize('com_tenant_settings_nothing');
    // A model reference reads as the model ("Anthropic: Claude Opus"); anything else that is a text stays as it is.
    if (typeof value === 'string') return refLabel(config, value);
    if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      return value.length > 0
        ? value.map((v) => refLabel(config, v)).join(', ')
        : localize('com_tenant_settings_nothing');
    }
    // A provider's list of models reads as the models' names.
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every(
        (v) => v !== null && typeof v === 'object' && typeof (v as any).label === 'string',
      )
    ) {
      return value.map((v) => (v as { label: string }).label).join(', ');
    }
    // Vera Code's numbers by machine read as "name: number".
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((v) => typeof v?.name === 'string' && v.atOnce !== undefined)
    ) {
      return value.map((v) => `${v.name}: ${v.atOnce}`).join(', ');
    }
    return showValue(value);
  };
  /** The same, for the two fields a face is chosen with, which read as what the person picked rather than as the file's block. */
  const sayAt = (path: Path, value: unknown): string => {
    if (path[0] === 'voices' && path[2] === 'avatar' && path.length === 3) {
      return avatarWords(value, localize);
    }
    if (path[0] === 'brand' && path[1] === 'faceStyle') {
      return localize(STYLE_NAMES[styleOf({ style: value })]);
    }
    return say(value);
  };
  return (
    <div className="max-h-64 overflow-auto text-xs" data-testid="change-summary">
      <ul className="flex flex-col gap-2">
        {Object.values(staged.edits).map(({ path, value }) => (
          <li key={pathText(path)}>
            <span className="font-medium" title={pathText(path)}>
              {describePath(schema, config ?? {}, path, lang)}
            </span>
            <div className={`mt-0.5 rounded px-1 break-words ${TONE.del}`}>
              {MARK.del}
              {sayAt(path, valueAt(config, path))}
            </div>
            <div className={`rounded px-1 break-words ${TONE.add}`}>
              {MARK.add}
              {sayAt(path, value)}
            </div>
          </li>
        ))}
        {staged.secrets ? (
          <li>
            <span className="font-medium">
              {localize('com_tenant_settings_storage_key_change')}
            </span>
          </li>
        ) : null}
        {backupRows.map((row) => (
          <li key={`backup-${row.key}`}>
            <span className="font-medium">{row.label}</span>
            <div className={`mt-0.5 rounded px-1 break-words ${TONE.del}`}>
              {MARK.del}
              {row.before}
            </div>
            <div className={`rounded px-1 break-words ${TONE.add}`}>
              {MARK.add}
              {row.after}
            </div>
          </li>
        ))}
        {staged.signIn?.clientId !== undefined ? (
          <li key="sign-in-client-id">
            <span className="font-medium">{localize('com_tenant_settings_login_client_id')}</span>
            <div className={`rounded px-1 break-words ${TONE.add}`}>
              {MARK.add}
              {staged.signIn.clientId}
            </div>
          </li>
        ) : null}
        {staged.signIn?.clientSecret !== undefined ? (
          <li key="sign-in-client-secret">
            <span className="font-medium">{localize('com_tenant_settings_login_secret')}</span>
            <div className={`rounded px-1 break-words ${TONE.add}`}>
              {MARK.add}
              {localize('com_tenant_settings_login_summary_secret')}
            </div>
          </li>
        ) : null}
        {Object.entries(staged.files).map(([path, text]) => (
          <li key={path}>
            <code className="font-mono font-medium">{path}</code>
            <pre className="mt-0.5 font-mono break-words whitespace-pre-wrap">
              {trimmed(lineDiff(staged.originals[path] ?? '', text)).map((line, i) => (
                <div key={i} className={`rounded px-1 ${TONE[line.type]}`}>
                  {MARK[line.type]}
                  {line.text}
                </div>
              ))}
            </pre>
          </li>
        ))}
        {Object.keys(staged.images).map((path) => (
          <li key={path}>
            <code className="font-mono font-medium">{path}</code>{' '}
            {localize('com_tenant_settings_image_new')}
          </li>
        ))}
      </ul>
    </div>
  );
}
