/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The route of the Agents page. An address that names an agent of one's own the person does not have (somebody else's, or
 * gone) says so, with a way to the list, instead of showing another agent's sheet.
 */
import { Button } from '@librechat/client';
import { Link, useParams } from 'react-router-dom';
import { useGetStartupConfig, useOwnAgentsQuery } from '~/data-provider';
import { isOwnVoice, ownVoiceId, recordIdOfVoice } from '~/utils/ownAgents';
import PageShell from '~/components/PageShell/PageShell';
import { keptSheet, sheetKey } from './sheetStorage';
import { useAuthContext, useLocalize } from '~/hooks';
import AgentsView from './AgentsView';

export default function AgentsRoute() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { voiceId } = useParams();
  const { data: startupConfig } = useGetStartupConfig();
  const making = startupConfig?.ownAgents === true;
  const mine = useOwnAgentsQuery(making);

  const read = making ? mine.isSuccess && !mine.isFetching : startupConfig != null;
  const notHere =
    read &&
    voiceId != null &&
    isOwnVoice(voiceId) &&
    mine.data?.agents.some(({ id }) => ownVoiceId(id) === voiceId) !== true &&
    /* Words typed for an agent deleted elsewhere are the page's to carry to a new sheet. */
    keptSheet(sheetKey(user?.id, recordIdOfVoice(voiceId))) == null;

  if (!notHere) {
    return <AgentsView />;
  }
  return (
    <PageShell title={localize('com_ui_agents')}>
      <div className="flex flex-col items-start gap-4" data-testid="agent-not-here">
        <p role="status" className="text-sm">
          {localize('com_own_agents_not_here')}
        </p>
        <Button asChild variant="outline" className="min-h-11">
          <Link to="/agents">{localize('com_own_agents_see_list')}</Link>
        </Button>
      </div>
    </PageShell>
  );
}
