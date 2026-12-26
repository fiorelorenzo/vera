import { useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@librechat/client';
import { request } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { settings } from './wizard/api';
import { StepDialog } from '../ui';

/** What a tool says of itself to whoever calls it, and the mark of that very form. */
export type ChangedTool = {
  name: string;
  digest: string;
  description: string;
  inputs: string;
  before?: { description: string; inputs: string };
};

export type ToolChange = {
  /** The rules of the configuration that match no tool of this connector any more. */
  quiet: string[];
  /** The tools nobody has sorted, which ask before they run. */
  tools: string[];
  /** Tools that declare they only read since somebody last looked: Vera's own rounds leave them out until then. */
  reads?: string[];
  /** Tools that say something else of themselves than what was accepted: apps outside Vera do not get them. */
  changed?: ChangedTool[];
};

/**
 * A tool's words with what cannot be seen written out: control, format (bidirectional overrides, zero-width and tag characters),
 * private-use and every other ignorable character could show a person something else than what an app reads.
 */
export const visible = (text: string) =>
  text.replace(
    /[^\P{C}\n]|\p{Default_Ignorable_Code_Point}/gu,
    (character) => `\\u{${character.codePointAt(0)?.toString(16).toUpperCase()}}`,
  );

/** The inputs one to a line, so that a line that changed is found. */
const spread = (inputs: string) => {
  try {
    return JSON.stringify(JSON.parse(inputs), null, 1);
  } catch {
    return inputs;
  }
};

/** Which of `parts` are not in the longest run of parts, in order, that `others` holds too. */
function differing(parts: string[], others: string[]): boolean[] {
  const width = others.length + 1;
  const common = new Uint16Array((parts.length + 1) * width);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    for (let j = others.length - 1; j >= 0; j -= 1) {
      common[i * width + j] =
        parts[i] === others[j]
          ? common[(i + 1) * width + j + 1] + 1
          : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  const differs = parts.map(() => true);
  for (let i = 0, j = 0; i < parts.length && j < others.length; ) {
    if (parts[i] === others[j]) {
      differs[i] = false;
      i += 1;
      j += 1;
    } else if (common[(i + 1) * width + j] >= common[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return differs;
}

/** A text with the parts another does not hold marked: words of a description, lines of the inputs. */
function Marked({ text, against, by }: { text: string; against?: string; by: RegExp }) {
  if (against === undefined) {
    return <>{visible(text)}</>;
  }
  const parts = text.split(by).filter(Boolean);
  const differs = differing(parts, against.split(by).filter(Boolean));
  /* Parts that differ side by side are one mark, so a sentence added reads as a sentence. */
  const runs: { text: string; marked: boolean }[] = [];
  parts.forEach((part, index) => {
    const last = runs[runs.length - 1];
    if (last && last.marked === differs[index]) {
      last.text += part;
    } else {
      runs.push({ text: part, marked: differs[index] });
    }
  });
  return (
    <>
      {runs.map((run, index) =>
        run.marked ? (
          <mark
            key={index}
            className="bg-status-warning-subtle text-text-primary ring-status-warning-border rounded-sm ring-1"
          >
            {visible(run.text)}
          </mark>
        ) : (
          visible(run.text)
        ),
      )}
    </>
  );
}

/** One thing a tool says of itself, whole: as it says it now, under what it said before when that was another. */
function Said({
  label,
  before,
  now,
  code = false,
}: {
  label: string;
  before?: string;
  now: string;
  code?: boolean;
}) {
  const t = useLocalize();
  if (before === now) {
    return null;
  }
  const by = code ? /(\n)/ : /(\s+)/;
  const box = `border-border-light mt-1 rounded-md border px-2 py-1.5 whitespace-pre-wrap break-words ${
    code ? 'font-mono text-xs' : 'text-sm'
  }`;
  return (
    <div className="mt-2">
      <p className="text-xs font-semibold">{label}</p>
      {before !== undefined ? (
        <>
          <p className="text-text-secondary mt-1 text-xs">
            {t('com_tenant_settings_tools_review_before')}
          </p>
          <div className={`${box} text-text-secondary`}>
            <Marked text={before} against={now} by={by} />
          </div>
          <p className="text-text-secondary mt-1 text-xs">
            {t('com_tenant_settings_tools_review_now')}
          </p>
        </>
      ) : null}
      <div className={box}>
        <Marked text={now} against={before} by={by} />
      </div>
    </div>
  );
}

/**
 * What a connector's maker changed under its rules, over the Connectors list: the rules that match nothing, the new names to
 * sort, and the button that says somebody has looked, after which they stop asking. Absent while no connector changed. Looking
 * takes the cards away for everyone who uses the connector, so only someone who `canDismiss` it is offered the button.
 */
export function ChangedTools({
  changes,
  titleOf,
  canDismiss,
  unreadable = false,
}: {
  changes: Record<string, ToolChange>;
  titleOf: (server: string) => string;
  canDismiss: boolean;
  unreadable?: boolean;
}) {
  const t = useLocalize();
  const client = useQueryClient();
  const seen = useMutation<unknown, unknown, string>(
    (server) => request.post(settings(`/connectors/${encodeURIComponent(server)}/seen`), {}),
    { onSuccess: () => client.invalidateQueries(['tenant-settings']) },
  );
  const [reading, setReading] = useState<string | null>(null);
  const accept = useMutation<unknown, unknown, { server: string; tools: ChangedTool[] }>(
    ({ server, tools }) =>
      request.post(settings(`/connectors/${encodeURIComponent(server)}/accept`), {
        tools: Object.fromEntries(tools.map((tool) => [tool.name, tool.digest])),
      }),
    {
      onSuccess: () => setReading(null),
      /* A tool that changed again since it was shown is shown anew. */
      onSettled: () => client.invalidateQueries(['tenant-settings']),
    },
  );
  const read = reading === null ? undefined : changes[reading]?.changed;
  const names = Object.keys(changes);
  if (names.length === 0 && !unreadable) {
    return null;
  }
  return (
    <section
      aria-label={t('com_tenant_settings_tools_changed_title')}
      data-testid="connectors-changed-tools"
      className="border-status-warning-border bg-status-warning-subtle text-text-primary mb-6 rounded-lg border px-3 py-2 text-sm"
    >
      <p role="status" className="flex items-center gap-2 font-semibold">
        <TriangleAlert aria-hidden="true" className="text-status-warning h-4 w-4 shrink-0" />
        {t('com_tenant_settings_tools_changed_title')}
      </p>
      {unreadable ? <p className="mt-1">{t('com_tenant_settings_tools_unreadable')}</p> : null}
      {names.length > 0 ? (
        <p className="text-text-secondary mt-1">{t('com_tenant_settings_tools_changed_help')}</p>
      ) : null}
      <ul className="divide-border-light mt-1 divide-y">
        {names.map((server) => (
          <li
            key={server}
            data-testid={`changed-tools-${server}`}
            className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 py-2"
          >
            <div className="min-w-0 flex-[1_1_16rem]">
              <p className="font-medium">{titleOf(server)}</p>
              {changes[server].quiet.length > 0 ? (
                <p className="break-words">
                  {t('com_tenant_settings_tools_changed_quiet', {
                    0: changes[server].quiet.join(', '),
                  })}
                </p>
              ) : null}
              {changes[server].tools.length > 0 ? (
                <p className="break-words">
                  {t('com_tenant_settings_tools_changed_new', {
                    0: changes[server].tools.join(', '),
                  })}
                </p>
              ) : null}
              {(changes[server].changed?.length ?? 0) > 0 ? (
                <p className="break-words">
                  {t('com_tenant_settings_tools_changed_outside', {
                    0: changes[server].changed?.map((tool) => tool.name).join(', ') ?? '',
                  })}
                </p>
              ) : null}
              {(changes[server].reads?.length ?? 0) > 0 ? (
                <p className="break-words">
                  {t('com_tenant_settings_tools_changed_reads', {
                    0: changes[server].reads?.join(', ') ?? '',
                  })}
                </p>
              ) : null}
            </div>
            {canDismiss ? (
              <div className="flex flex-wrap gap-2">
                {(changes[server].changed?.length ?? 0) > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      accept.reset();
                      setReading(server);
                    }}
                  >
                    {t('com_tenant_settings_tools_review')}
                  </Button>
                ) : null}
                {/* Looking is about the chat's cards: it accepts nothing an app outside reads. */}
                {changes[server].quiet.length > 0 ||
                changes[server].tools.length > 0 ||
                (changes[server].reads?.length ?? 0) > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={seen.isLoading}
                    onClick={() => seen.mutate(server)}
                  >
                    {t('com_tenant_settings_tools_changed_seen')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {seen.isError ? (
        <p role="alert" className="text-status-error mt-1">
          {t('com_tenant_settings_tools_changed_failed')}
        </p>
      ) : null}
      {reading !== null && read !== undefined ? (
        <StepDialog
          open
          wide
          onOpenChange={(open) => (open ? undefined : setReading(null))}
          title={t('com_tenant_settings_tools_review_title', { 0: titleOf(reading) })}
          step={0}
          steps={1}
          footer={
            <>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setReading(null)}
              >
                {t('com_ui_cancel')}
              </Button>
              <Button
                type="button"
                variant="submit"
                className="min-h-11"
                disabled={accept.isLoading}
                onClick={() => accept.mutate({ server: reading, tools: read })}
              >
                {t('com_tenant_settings_tools_review_accept')}
              </Button>
            </>
          }
        >
          <p className="text-text-secondary text-sm">
            {t('com_tenant_settings_tools_review_help')}
          </p>
          {accept.isError ? (
            <p role="alert" className="text-status-error text-sm">
              {t('com_tenant_settings_tools_changed_failed')}
            </p>
          ) : null}
          <ul className="divide-border-light divide-y">
            {read.map((tool) => (
              <li key={tool.name} className="py-3">
                <h3 className="text-sm font-semibold break-all">{visible(tool.name)}</h3>
                <Said
                  label={t('com_tenant_settings_tools_review_description')}
                  before={tool.before?.description}
                  now={tool.description}
                />
                <Said
                  label={t('com_tenant_settings_tools_review_inputs')}
                  before={tool.before && spread(tool.before.inputs)}
                  now={spread(tool.inputs)}
                  code
                />
              </li>
            ))}
          </ul>
        </StepDialog>
      ) : null}
    </section>
  );
}
