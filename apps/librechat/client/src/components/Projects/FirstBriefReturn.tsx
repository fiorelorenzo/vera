/**
 * TENANT-ONLY. Stands in the chat while the words of a project's first question are on their way: once their turn is taken, the
 * person goes back to the project's page, which says the brief is being written. The turn runs on without the chat on screen.
 * Where others read the project they stay, since the write asks for their yes there.
 */
import { useEffect } from 'react';
import { useRecoilValue } from 'recoil';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Constants, QueryKeys, dataService } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import { useActiveJobs } from '~/data-provider';
import { takeFirstBrief } from './firstSteps';
import store from '~/store';

export default function FirstBriefReturn({ index }: { index: number }) {
  const navigate = useNavigate();
  const conversation = useRecoilValue(store.conversationByIndex(index));
  const { data } = useActiveJobs();
  const projectId = conversation?.chatProjectId;
  const conversationId = conversation?.conversationId;
  /* What the chat on screen holds, read from the cache the chat fills and never fetched here. */
  const { data: messages } = useQuery<TMessage[]>(
    [QueryKeys.messages, conversationId],
    () => dataService.getMessagesByConvoId(conversationId ?? ''),
    { enabled: false },
  );
  const openedWith = messages?.find((message) => message.isCreatedByUser)?.text;

  useEffect(() => {
    if (!projectId || !conversationId || conversationId === Constants.NEW_CONVO || !openedWith) {
      return;
    }
    if (!data?.activeJobIds.includes(conversationId)) {
      return;
    }
    if (takeFirstBrief(projectId, conversationId, openedWith)?.stay === false) {
      navigate(`/projects/${projectId}`);
    }
  }, [projectId, conversationId, openedWith, data, navigate]);

  return null;
}
