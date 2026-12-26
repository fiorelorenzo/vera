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

/** One thing a tool says of itself: as it says it now, under what it said before when that was another. */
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
  const box = `border-border-light mt-1 max-h-40 overflow-y-auto rounded-md border px-2 py-1.5 whitespace-pre-wrap break-words ${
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
          <div className={`${box} text-text-secondary`}>{before}</div>
          <p className="text-text-secondary mt-1 text-xs">
            {t('com_tenant_settings_tools_review_now')}
          </p>
        </>
      ) : null}
      <div className={box}>{now}</div>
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
}: {
  changes: Record<string, ToolChange>;
  titleOf: (server: string) => string;
  canDismiss: boolean;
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
  if (names.length === 0) {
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
      <p className="text-text-secondary mt-1">{t('com_tenant_settings_tools_changed_help')}</p>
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
                <h3 className="text-sm font-semibold break-all">{tool.name}</h3>
                <Said
                  label={t('com_tenant_settings_tools_review_description')}
                  before={tool.before?.description}
                  now={tool.description}
                />
                <Said
                  label={t('com_tenant_settings_tools_review_inputs')}
                  before={tool.before?.inputs}
                  now={tool.inputs}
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
