/** TENANT-ONLY. Vera's own catalog: previews, galleries, message drafts, tables, facts and the cards the head already draws. */
import { useContext, useId, useMemo } from 'react';
import type { ReactNode } from 'react';
import { Textarea } from '@librechat/client';
import {
  SURFACE_LIMITS,
  childRefs,
  readAction,
  resolveOpenTarget,
  displayText,
  referenceOf,
  readPointer,
  resolveList,
  resolveText,
  resolveValue,
} from 'librechat-data-provider';
import type { NodeProps } from './context';
import {
  parseCalendarEvents,
  parseLinearIssues,
  parseStripeList,
} from '~/components/Chat/Messages/Content/ToolResultCards';
import type { ToolResultCardData } from '~/components/Chat/Messages/Content/ToolResultCards';
import { ToolResultCardView } from '~/components/Chat/Messages/Content/ToolResultCards/ToolResultCard';
import { BrowserSessionOfProfile } from '~/components/Chat/Messages/Content/ToolResultCards/BrowserSessions';
import { GalleryContext, useSurface } from './context';
import ArtifactInline from '~/components/PublishedArtifacts/inline/ArtifactInline';
import { ActionButton } from './layout';
import SurfaceImage from './SurfaceImage';
import DriveDetails, { DriveThumbnail } from './DriveDetails';
import LinkedText from './addresses';
import { Children, Node } from './Node';
import { useInput } from './inputs';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The page of one artifact, the address its preview opens. */
const ARTIFACT_PATH = /^\/artifacts\/([a-z0-9][a-z0-9-]{1,62})$/;

interface Fact {
  label: string;
  value: string;
}

/** The first `{label, value}` rows a value holds; anything else in the list is left out. */
function factsOf(value: unknown): Fact[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .slice(0, SURFACE_LIMITS.facts)
    .flatMap((item: { label?: unknown; value?: unknown } | null) => {
      const held = displayText(item?.value);
      return held === '' ? [] : [{ label: displayText(item?.label), value: held }];
    });
}

function FactList({ facts }: { facts: Fact[] }): ReactNode {
  if (facts.length === 0) {
    return null;
  }
  return (
    <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
      {facts.map((fact, index) => (
        <div key={index} className="contents">
          <dt className="text-text-secondary">{fact.label}</dt>
          <dd className="text-text-primary [overflow-wrap:anywhere]">
            <LinkedText text={fact.value} path />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function Facts({ component, scope }: NodeProps): ReactNode {
  const { data } = useSurface();
  return <FactList facts={factsOf(resolveValue(component.facts, data, scope))} />;
}

export function ObjectPreview({ component, scope }: NodeProps): ReactNode {
  const { data, locked, surface } = useSurface();
  const localize = useLocalize();
  const titleId = useId();
  const choice = useContext(GalleryContext);
  const reference = referenceOf(component.title, scope, surface.refs);
  /** A title bound to the whole of what a reference holds reads its name. */
  const held =
    resolveText(component.title, data, scope) ||
    (reference == null || reference.kind === 'call'
      ? ''
      : resolveText(
          {
            '@path': `${reference.target}/${reference.kind === 'artifact' ? 'title' : 'name'}`,
          },
          data,
        ));
  /** A reference the person cannot read, or that names nothing, leaves the title empty: say so, never a blank row. */
  const missing = held === '' && reference != null;
  const drive =
    !missing && reference?.kind === 'drive' ? readPointer(data, reference.target) : undefined;
  const title = missing ? localize('com_ui_surface_not_found') : held;
  const subtitle = resolveText(component.subtitle, data, scope);
  const facts = factsOf(resolveValue(component.facts, data, scope));
  const value = resolveText(component.value, data, scope);
  const selectable = choice != null && value !== '';
  const checked = selectable && choice.selected.includes(value);
  const large = component.variant === 'large';
  const radioId = useId();
  const pictureAlt = resolveText(component.imageDescription, data, scope);
  const pictureSize = large ? 'h-32 w-full' : 'h-12 w-16 shrink-0';
  /** The surface's own picture wins; a Drive file without one shows the thumbnail Google keeps of it. */
  const picture =
    component.image !== undefined ? (
      <SurfaceImage
        source={component.image}
        scope={scope}
        alt={pictureAlt}
        className={pictureSize}
      />
    ) : (
      drive != null &&
      reference != null && (
        <DriveThumbnail
          file={drive}
          reference={reference}
          alt={pictureAlt}
          className={pictureSize}
        />
      )
    );
  const openLabel = localize('com_ui_surface_open');
  const open = !missing && component.action !== undefined && (
    <ActionButton component={component} scope={scope} caption={openLabel} describedBy={titleId}>
      {openLabel}
    </ActionButton>
  );
  /** A card whose button opens one of the person's artifacts also opens it here, where MCP Apps run. */
  const action = missing ? null : readAction(component, data, scope);
  const artifact =
    action?.name === 'open'
      ? ARTIFACT_PATH.exec(resolveOpenTarget(action.context.url)?.href ?? '')?.[1]
      : undefined;
  const inline = artifact !== undefined && <ArtifactInline slug={artifact} title={title} />;
  const body = (
    <span className="min-w-0 flex-1">
      <span
        id={titleId}
        className="text-text-primary block text-sm font-semibold [overflow-wrap:anywhere]"
      >
        <LinkedText text={title} />
      </span>
      {subtitle !== '' && (
        <span className="text-text-secondary block text-xs [overflow-wrap:anywhere]">
          <LinkedText text={subtitle} />
        </span>
      )}
    </span>
  );
  if (large) {
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {body}
        {picture}
        <FactList facts={facts} />
        {open !== false && <div>{open}</div>}
        {inline}
        {drive != null && <DriveDetails file={drive} />}
      </div>
    );
  }
  const row = (
    <>
      {picture}
      {body}
      {selectable && (
        <input
          id={radioId}
          type={choice.multiple ? 'checkbox' : 'radio'}
          name={choice.name}
          className="accent-status-info size-4 shrink-0"
          checked={checked}
          disabled={locked}
          onChange={() => choice.choose(value)}
        />
      )}
    </>
  );
  const frame = cn(
    'border-border-light bg-surface-primary flex min-w-0 items-center gap-3 rounded-md border p-2',
    checked && 'border-status-info ring-status-info ring-1',
  );
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {selectable ? (
        /** `htmlFor` names the choice: a picture's own button inside the row is not what a click on the row presses. */
        <label htmlFor={radioId} className={cn(frame, !locked && 'cursor-pointer')}>
          {row}
        </label>
      ) : (
        <div className={frame}>{row}</div>
      )}
      <FactList facts={facts} />
      {open !== false && <div>{open}</div>}
      {inline}
      {drive != null && <DriveDetails file={drive} />}
    </div>
  );
}

export function Gallery(props: NodeProps): ReactNode {
  const { component, scope } = props;
  return component.value === undefined ? (
    <Tiles component={component} scope={scope} />
  ) : (
    <SelectableGallery component={component} scope={scope} />
  );
}

/** A gallery nothing is chosen from: pictures as a grid of squares, anything else one under the other. */
function Tiles({ component, scope }: NodeProps): ReactNode {
  const { surface, data } = useSurface();
  const items = childRefs(component.children, data, scope);
  const pictures = items.every((item) => surface.components.get(item.id)?.component === 'Image');
  return (
    <ul
      className={cn(
        'min-w-0 gap-1',
        pictures ? 'grid max-w-sm grid-cols-3' : 'flex flex-col gap-2',
      )}
      aria-label={resolveText(component.label, data, scope) || undefined}
    >
      {items.map((item) => (
        <li
          key={item.key}
          className={cn('min-w-0', pictures && '[&>*]:aspect-square [&>*]:h-auto [&>*]:w-full')}
        >
          <Node id={item.id} scope={item.scope} />
        </li>
      ))}
    </ul>
  );
}

function SelectableGallery(props: NodeProps): ReactNode {
  const { component, scope } = props;
  const { data, locked, idPrefix } = useSurface();
  const [input, value, set] = useInput(props);
  const localize = useLocalize();
  const multiple = component.variant === 'multipleSelection';
  const selected = value as string[];
  const label = resolveText(component.label, data, scope);
  const choice = useMemo(
    () => ({
      name: `${idPrefix}-${input.key}`,
      multiple,
      selected,
      choose: (option: string) => {
        if (!multiple) {
          set([option]);
          return;
        }
        set(
          selected.includes(option)
            ? selected.filter((held) => held !== option)
            : [...selected, option],
        );
      },
    }),
    [idPrefix, input.key, multiple, selected, set],
  );
  return (
    <fieldset className="min-w-0" disabled={locked}>
      <legend className={cn('text-text-secondary mb-1 text-xs', label === '' && 'sr-only')}>
        {label || localize('com_ui_surface_choose')}
      </legend>
      <GalleryContext.Provider value={choice}>
        <div className="flex min-w-0 flex-col gap-2">
          <Children of={component.children} scope={scope} />
        </div>
      </GalleryContext.Provider>
    </fieldset>
  );
}

export function MessageDraft(props: NodeProps): ReactNode {
  const { component, scope } = props;
  const { data } = useSurface();
  const localize = useLocalize();
  const id = useId();
  const channel = resolveText(component.channel, data, scope);
  const from = resolveText(component.from, data, scope);
  const subject = resolveText(component.subject, data, scope);
  const attachments = resolveList(component.attachments, data, scope).slice(
    0,
    SURFACE_LIMITS.attachments,
  );
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p id={id} className="text-text-secondary text-xs [overflow-wrap:anywhere]">
        {channel}
        {' · '}
        {localize('com_ui_surface_to', { 0: resolveText(component.to, data, scope) })}
        {from !== '' && ` · ${localize('com_ui_surface_from', { 0: from })}`}
      </p>
      {subject !== '' && (
        <p className="text-text-primary text-sm font-semibold [overflow-wrap:anywhere]">
          {subject}
        </p>
      )}
      {component.editable === true ? (
        <EditableBody {...props} labelledBy={id} />
      ) : (
        <p className="bg-surface-secondary text-text-primary rounded-lg px-3 py-2 text-sm [overflow-wrap:anywhere] whitespace-pre-wrap">
          {resolveText(component.body, data, scope)}
        </p>
      )}
      {attachments.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label={localize('com_ui_surface_attachments')}>
          {attachments.map((name, index) => (
            <li
              key={index}
              className="border-border-light text-text-secondary max-w-full truncate rounded-md border px-1.5 text-xs leading-5"
            >
              {name}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function EditableBody(props: NodeProps & { labelledBy: string }): ReactNode {
  const { locked } = useSurface();
  const [, value, set] = useInput(props);
  return (
    <Textarea
      aria-labelledby={props.labelledBy}
      value={String(value)}
      disabled={locked}
      rows={4}
      maxLength={4000}
      onChange={(event) => set(event.target.value)}
    />
  );
}

export function Table({ component, scope }: NodeProps): ReactNode {
  const { data } = useSurface();
  const localize = useLocalize();
  const columns = component.columns as Array<{ key: string; label: string; align?: string }>;
  const value = resolveValue(component.rows, data, scope);
  const rows = (Array.isArray(value) ? value : []) as Array<Record<string, unknown> | null>;
  const cell = 'border-border-light border-b px-2 py-1.5 align-top not-first:border-l';
  return (
    <div
      className="border-border-light min-w-0 overflow-x-auto rounded-md border"
      tabIndex={0}
      role="region"
      aria-label={localize('com_ui_surface_table')}
    >
      <table className="w-full border-collapse text-xs">
        <thead className="bg-surface-secondary">
          <tr>
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={cn(
                  cell,
                  'text-text-secondary border-b-border-medium font-medium',
                  column.align === 'end' ? 'text-end' : 'text-start',
                )}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr:last-child>td]:border-b-0">
          {rows.slice(0, SURFACE_LIMITS.rows).map((row, index) => (
            <tr key={index}>
              {columns.map((column) => (
                <td
                  key={column.key}
                  className={cn(
                    cell,
                    'text-text-primary',
                    column.align === 'end' && 'text-end tabular-nums',
                  )}
                >
                  <LinkedText text={resolveText(row?.[column.key], data)} path />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A card the head already draws, read from the tool result a surface holds by the same parser; unreadable, it draws nothing. */
function EmbeddedCard({
  component,
  scope,
  parse,
}: NodeProps & { parse: (output: unknown) => ToolResultCardData | null }): ReactNode {
  const { data } = useSurface();
  const result = resolveValue(component.result, data, scope);
  const output = typeof result === 'string' ? result : JSON.stringify(result);
  const card = useMemo(() => parse(output), [parse, output]);
  return card == null ? null : <ToolResultCardView data={card} />;
}

export function LinearIssues(props: NodeProps): ReactNode {
  return <EmbeddedCard {...props} parse={parseLinearIssues} />;
}

export function CalendarAgenda(props: NodeProps): ReactNode {
  return <EmbeddedCard {...props} parse={parseCalendarEvents} />;
}

export function StripeList(props: NodeProps): ReactNode {
  return <EmbeddedCard {...props} parse={parseStripeList} />;
}

export function BrowserSession({ component, scope }: NodeProps): ReactNode {
  const { data } = useSurface();
  return <BrowserSessionOfProfile profile={resolveText(component.profile, data, scope)} />;
}
