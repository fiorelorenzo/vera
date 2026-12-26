/**
 * TENANT-ONLY. Opens a new chat of a project with a message already sent in it: a question asked from the project's page,
 * or a plan gone on with, by its voice, where its own chat no longer can.
 */
import { useCallback } from 'react';
import { useRecoilValue } from 'recoil';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Constants, QueryKeys } from 'librechat-data-provider';
import useNewConvo from './useNewConvo';
import { clearMessagesCache } from '~/utils';
import store from '~/store';

export default function useAskInProject() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const { newConversation } = useNewConvo();

  return useCallback(
    (projectId: string, text: string, voice?: string) => {
      clearMessagesCache(queryClient, conversation?.conversationId);
      queryClient.invalidateQueries([QueryKeys.messages]);
      const query = new URLSearchParams({ projectId, q: text, submit: 'true' });
      /* A voice's preset is named after it. */
      if (voice) {
        query.set('spec', voice);
      }
      navigate(`/c/${Constants.NEW_CONVO}?${query}`);
      newConversation({ template: { chatProjectId: projectId } });
    },
    [conversation?.conversationId, navigate, newConversation, queryClient],
  );
}
