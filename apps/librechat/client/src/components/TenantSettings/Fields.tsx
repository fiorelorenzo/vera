import { Input, Switch, Textarea } from '@librechat/client';
import { ChoiceList, Segmented } from './Choices';
import { SettingRow } from './ui';
import { currentValue, fromLines, pick, toLines } from './ops';
import type { Staged } from './ops';
import type { Path, SchemaNode } from './types';

type Props = {
  id: string;
  node: SchemaNode | undefined;
  path: Path;
  config: unknown;
  staged: Staged;
  lang: string;
  onChange: (path: Path, value: unknown) => void;
  /** Overrides the schema's own label (a list item has none worth showing). */
  label?: string;
  /** The area is read only for this person. */
  disabled?: boolean;
};

/** The leaf's shape in one word, from the schema alone. A union (a text, or one per language) is a `text` when it holds one. */
function kindOf(node: SchemaNode | undefined, value: unknown): string {
  if (!node) return 'none';
  if (node.enum) return 'enum';
  if (node.type === 'boolean') return 'boolean';
  if (node.type === 'integer' || node.type === 'number') return 'number';
  if (node.type === 'array' && node.items?.type === 'string') return 'lines';
  if (node.type === 'string') return 'text';
  if (node.anyOf && typeof value === 'string') return 'text';
  return 'none';
}

/**
 * One setting drawn from its schema node: a switch, a choice, a number, a text or a list of lines, with the schema's own
 * label and help in the person's language. A value the schema cannot draw here (a record, a text per language) is left out
 * by the caller, never drawn wrong.
 */
export function Field({ id, node, path, config, staged, lang, onChange, label, disabled }: Props) {
  const value = currentValue(config, staged, path);
  const kind = kindOf(node, value);
  const meta = node?.['x-vera'];
  if (kind === 'none' || meta?.editable === false) return null;
  const title = label ?? pick(meta?.label, lang);
  const help = pick(meta?.help, lang);
  const dirty = JSON.stringify(path) in staged.edits;
  const labelId = `${id}-label`;
  if (kind === 'boolean') {
    return (
      <div className="flex items-start justify-between gap-4 py-3">
        <div className="min-w-0">
          <span id={labelId} className="text-text-primary text-sm font-medium">
            {title}
            {dirty ? <span className="text-text-secondary ml-2 text-xs">*</span> : null}
          </span>
          {help ? <p className="text-text-secondary mt-0.5 text-xs">{help}</p> : null}
        </div>
        <Switch
          aria-labelledby={labelId}
          disabled={disabled}
          /* Nothing written in the file is what the schema gives, which is not always off. */
          checked={(value ?? node?.default) === true}
          onCheckedChange={(next) => onChange(path, next)}
        />
      </div>
    );
  }
  return (
    <SettingRow label={title} labelId={labelId} help={help} dirty={dirty}>
      <Control
        kind={kind}
        labelId={labelId}
        node={node}
        value={value}
        path={path}
        onChange={onChange}
        disabled={disabled}
      />
    </SettingRow>
  );
}

type ControlProps = {
  kind: string;
  labelId: string;
  node: SchemaNode | undefined;
  value: unknown;
  path: Path;
  onChange: (path: Path, value: unknown) => void;
  disabled?: boolean;
};

function Control({ kind, labelId, node, value, path, onChange, disabled }: ControlProps) {
  if (kind === 'enum') {
    const options = (node?.enum ?? []).map((option) => ({ value: option, label: option }));
    const chosen = typeof value === 'string' ? value : undefined;
    // A few short answers are one joined control; a longer list keeps its chips.
    return options.length <= 4 ? (
      <Segmented
        disabled={disabled}
        label={labelId}
        labelledBy={labelId}
        value={chosen}
        onChange={(next) => onChange(path, next)}
        options={options}
      />
    ) : (
      <ChoiceList
        variant="chips"
        disabled={disabled}
        label={labelId}
        labelledBy={labelId}
        value={chosen}
        onChange={(next) => onChange(path, next)}
        options={options}
      />
    );
  }
  if (kind === 'number') {
    return (
      <Input
        aria-labelledby={labelId}
        disabled={disabled}
        type="number"
        className="border-border-medium bg-surface-secondary h-11 rounded-lg border"
        value={typeof value === 'number' ? value : ''}
        onChange={(e) => onChange(path, e.target.value === '' ? undefined : Number(e.target.value))}
      />
    );
  }
  if (kind === 'lines') {
    return (
      <Textarea
        aria-labelledby={labelId}
        disabled={disabled}
        rows={3}
        className="border-border-medium bg-surface-secondary rounded-lg border"
        value={toLines(value)}
        onChange={(e) => onChange(path, fromLines(e.target.value))}
      />
    );
  }
  return (
    <Input
      aria-labelledby={labelId}
      disabled={disabled}
      className="border-border-medium bg-surface-secondary h-11 rounded-lg border"
      value={typeof value === 'string' ? value : ''}
      onChange={(e) => onChange(path, e.target.value)}
    />
  );
}
