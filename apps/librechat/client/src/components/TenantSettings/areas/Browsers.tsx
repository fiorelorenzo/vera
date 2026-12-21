import { Button, EmptyState } from '@librechat/client';
import { Globe } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useAuthContext, useLocalize } from '~/hooks';
import { AreaIntro, AreaLoading, Callout } from '../ui';
import { problemText } from '../useTenantSettings';
import { useBrowsers } from '../useBrowsers';
import { BrowsersTable } from '../browsers/BrowsersTable';
import { ProfileWizard } from '../browsers/ProfileWizard';
import { readWizard, writeWizard } from '../browsers/wizardModel';
import { peopleOf } from '../people/ops';
import { voiceLabel } from '../labels';
import { currentValue, valueAt } from '../ops';
import type { AreaProps } from './types';

/**
 * Every browser of the installation, whoever's it is: one table with the owner as a column and a filter by person. An administrator makes a
 * browser for anyone, gives one to another person and chooses the voices that use it; what is theirs to do with their own is on the Connections page.
 */
export default function Browsers(props: AreaProps) {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const { user } = useAuthContext();
  const browsers = useBrowsers(true);
  /** Adding opens the wizard in place of the list, with its state in the address. */
  const startAdd = () =>
    setParams((current) => writeWizard(current, readWizard(new URLSearchParams())));

  if (browsers.isLoading) {
    return <AreaLoading />;
  }
  if (browsers.isError || !browsers.data) {
    return (
      <Callout tone="error">
        {problemText(browsers.error) || localize('com_tenant_settings_unavailable')}
      </Callout>
    );
  }
  const { enabled, reason, profiles } = browsers.data;
  const owners = [
    ...new Set([
      ...peopleOf(props.state.config),
      ...profiles.map((p) => p.owner).filter((owner): owner is string => owner !== null),
    ]),
  ].sort();
  const intro = (action?: boolean) => (
    <AreaIntro
      title={localize('com_tenant_settings_area_browsers')}
      text={localize('com_tenant_settings_browsers_intro')}
      action={
        action ? (
          <Button
            type="button"
            className="min-h-11"
            disabled={browsers.data?.canCreate === false}
            onClick={startAdd}
          >
            {localize('com_tenant_settings_browsers_add')}
          </Button>
        ) : undefined
      }
    />
  );
  if (!enabled) {
    return (
      <>
        {intro()}
        <Callout tone="info">{reason || localize('com_tenant_settings_browsers_off')}</Callout>
      </>
    );
  }
  if (
    params.get('add') === 'profile' &&
    (browsers.data.canCreate !== false || readWizard(params).profile !== null)
  ) {
    return <ProfileWizard owners={owners} />;
  }
  const voices: Array<Record<string, any>> = props.state.config.voices ?? [];
  const named = voices
    .filter((v) => v.foreign !== true)
    .map((v) => ({ id: String(v.id), label: voiceLabel(v, props.lang) }));

  // Which browsers stay headed is a field of the tenant file whose restart class is `service`: it is staged in the bar, which names the restart, like any other field.
  const headedPath = ['containerBrowser', 'headed'];
  const headedNow = (
    (currentValue(props.state.config, props.staged, headedPath) as string[] | undefined) ?? []
  ).map(String);
  const headed = props.canWrite
    ? {
        names: headedNow,
        onToggle: (name: string, on: boolean) => {
          const next = [...headedNow.filter((n) => n !== name), ...(on ? [name] : [])];
          // Nothing listed and nothing in the file is no edit, not an empty list written into it.
          const held = valueAt(props.state.config, headedPath) !== undefined;
          props.onChange(headedPath, next.length === 0 && !held ? undefined : next);
        },
      }
    : undefined;

  return (
    <>
      {intro(true)}
      {profiles.length === 0 ? (
        <EmptyState
          icon={Globe}
          title={localize('com_tenant_settings_browsers_empty_title')}
          description={localize('com_tenant_settings_browsers_empty')}
        />
      ) : (
        <BrowsersTable
          profiles={profiles}
          admin
          canGive={props.canWrite}
          owners={owners}
          voices={named}
          voiceNames={Object.fromEntries(named.map((v) => [v.id, v.label]))}
          me={user?.email}
          onJob={props.onJob}
          headed={headed}
        />
      )}
    </>
  );
}
