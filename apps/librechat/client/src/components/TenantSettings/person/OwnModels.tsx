/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Somebody who is only in a team").
 *
 * "Your models" of somebody who is only in a team: the keys their chats run on, in the same list and form as anybody's own keys
 * (`accounts/AccountsPanel.tsx`). No job, plan or model of the installation is theirs.
 */
import { useRecoilValue } from 'recoil';
import AccountsPanel from '../accounts/AccountsPanel';
import { useLocalize } from '~/hooks';
import { AreaIntro } from '../ui';
import store from '~/store';

export default function OwnModels() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  return (
    <div data-testid="person-models">
      <AreaIntro
        title={localize('com_settings_person_models')}
        text={localize('com_person_models_text')}
      />
      <p className="text-text-secondary mb-5 text-xs" data-testid="person-saves">
        {localize('com_settings_saves_server')}
      </p>
      <AccountsPanel lang={lang} />
    </div>
  );
}
