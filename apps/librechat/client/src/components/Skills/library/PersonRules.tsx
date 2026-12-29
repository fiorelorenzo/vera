/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Somebody who is only in a team").
 *
 * The three files of their own library, on the rules page's tabs and editor. Nothing else of the library is theirs: no proposals,
 * computers or history, so none of those is asked for.
 */
import { useId, useState } from 'react';
import { Loading } from '~/components/Loading';
import { Callout } from '~/components/TenantSettings/ui';
import { FILE_TAB, Tabs } from './RulesView';
import { TextEditor } from './TextEditor';
import { useLocalize } from '~/hooks';
import type { Directory } from './directory';
import { RULE_FILES } from './model';
import type { RuleFile } from './model';
import { useRules } from './api';

/** No computer and no voice has a name here: nothing on this page says one. */
const NOBODY: Directory = {
  ready: true,
  voices: [],
  machines: [],
  machinesKnown: false,
  voiceName: (id) => id,
  machineName: (id) => id,
};

export default function PersonRules() {
  const localize = useLocalize();
  const panelId = useId();
  const [file, setFile] = useState<RuleFile>('profile');
  const rules = useRules();

  if (rules.isLoading) {
    return <Loading label={localize('com_ui_loading')} />;
  }
  if (rules.isError) {
    return <Callout tone="error">{localize('com_skills_rules_unavailable')}</Callout>;
  }
  return (
    <article
      className="flex min-w-0 flex-col gap-3"
      aria-label={localize('com_skills_rules_title')}
    >
      <p className="text-text-secondary text-sm">{localize('com_person_rules_who_reads')}</p>
      <Tabs
        label={localize('com_skills_rules_title')}
        tabs={RULE_FILES.map((id) => ({ id, label: localize(FILE_TAB[id]) }))}
        value={file}
        onChange={(id) => setFile(id as RuleFile)}
        panelId={panelId}
      />
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-${file}`}
        className="min-w-0"
      >
        <TextEditor
          key={file}
          label={localize(FILE_TAB[file])}
          text={rules.data?.files[file]}
          loading={rules.isLoading}
          failed={rules.isError}
          canWrite
          savePath={`/rules/${file}.md`}
          historyFile={`rules/${file}.md`}
          history={false}
          directory={NOBODY}
          hint={localize('com_person_rules_save_hint')}
        />
      </div>
    </article>
  );
}
