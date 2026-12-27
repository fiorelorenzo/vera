/**
 * TENANT-ONLY. Stands in the chat while the words of a project's first question are on their way: once their turn is taken, the
 * person goes back to the project's page, which says the brief is being written. The turn runs on without the chat on screen.
 * Where others read the project they stay, since the write asks for their yes there.
 */
import { useEffect } from 'react';
import { useRecoilValue } from 'recoil';
import { useNavigate } from 'react-router-dom';
import { Constants } from 'librechat-data-provider';
import { useActiveJobs } from '~/data-provider';
import { takeFirstBrief } from './firstSteps';
import store from '~/store';

export default function FirstBriefReturn({ index }: { index: number }) {
  const navigate = useNavigate();
  const conversation = useRecoilValue(store.conversationByIndex(index));
  const { data } = useActiveJobs();
  const projectId = conversation?.chatProjectId;
  const conversationId = conversation?.conversationId;

  useEffect(() => {
    if (!projectId || !conversationId || conversationId === Constants.NEW_CONVO) {
      return;
    }
    if (!data?.activeJobIds.includes(conversationId)) {
      return;
    }
    if (takeFirstBrief(projectId, conversationId)?.stay === false) {
      navigate(`/projects/${projectId}`);
    }
  }, [projectId, conversationId, data, navigate]);

  return null;
}
