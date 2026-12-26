import React, { useMemo, useState } from 'react';
import { getDefaultStore, useAtom } from 'jotai';
import { filesFamily, isSubmittingFamily, resetSubmitting } from '@librechat/chat/react';
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { useForm } from 'react-hook-form';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BrowserRouter as Router } from 'react-router-dom';
import { QueryKeys, EModelEndpoint } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TFile, TConversation } from 'librechat-data-provider';
import type { ChatFormValues } from '~/common';
import { ChatContext, ChatFormProvider } from '~/Providers';
import { TargetContext } from '~/Providers/TargetContext';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { SteerHostTestProvider } from 'test/steerHost';
import ChatForm from '../ChatForm';

const mockTypedSend = jest.fn();
jest.mock('~/components/Chat/Messages/Send/useTypedSend', () => ({
  useTypedSend: () => mockTypedSend,
}));

const mockAsk = jest.fn();
const READY = { ready: true, pending: false, failed: false, retry: () => {} };

const conversation = {
  conversationId: 'conversation-1',
  endpoint: EModelEndpoint.agents,
  agent_id: 'agent-1',
  title: 'Code',
} as TConversation;

function Harness() {
  const [files, setFiles] = useAtom(filesFamily(0));
  const [isSubmitting] = useAtom(isSubmittingFamily(0));
  const [, setFilesLoading] = useState(false);
  const methods = useForm<ChatFormValues>({ defaultValues: { text: '' } });

  const chatHelpers = useMemo(
    () =>
      ({
        index: 0,
        conversation,
        setConversation: () => undefined,
        files,
        setFiles,
        isSubmitting,
        setIsSubmitting: () => undefined,
        filesLoading: false,
        setFilesLoading,
        newConversation: () => undefined,
        handleStopGenerating: () => undefined,
        stopGenerating: () => undefined,
        getMessages: () => undefined,
        setMessages: () => undefined,
        ask: mockAsk,
        regenerate: () => undefined,
        setSiblingIdx: () => undefined,
        abortScroll: false,
        setAbortScroll: () => undefined,
        preset: null,
        setPreset: () => undefined,
        optionSettings: {},
        setOptionSettings: () => undefined,
        handleRegenerate: () => undefined,
        handleContinue: () => undefined,
      }) as unknown as React.ContextType<typeof ChatContext>,
    [files, setFiles, isSubmitting],
  );

  return (
    <ChatFormProvider {...methods}>
      <ChatContext.Provider value={chatHelpers}>
        <ChatForm index={0} isLandingPage={false} footerBelow={false} centerFormOnLanding={false} />
      </ChatContext.Provider>
    </ChatFormProvider>
  );
}

const queryClients: QueryClient[] = [];

function renderComposer({ submitting }: { submitting: boolean }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClients.push(queryClient);
  queryClient.setQueryData<TFile[]>([QueryKeys.files], []);
  queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.agents]: { order: 0 } });

  return render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot initializeState={() => getDefaultStore().set(isSubmittingFamily(0), submitting)}>
        <SteerHostTestProvider>
          <Router>
            <AuthContextProvider authConfig={{ loginRedirect: '', test: true }}>
              <DndProvider backend={HTML5Backend}>
                <TargetContext.Provider value={READY}>
                  <Harness />
                </TargetContext.Provider>
              </DndProvider>
            </AuthContextProvider>
          </Router>
        </SteerHostTestProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  resetSubmitting(getDefaultStore());
  getDefaultStore().set(filesFamily(0), new Map());
});

describe('ChatForm while a message card waits', () => {
  beforeEach(() => {
    localStorage.clear();
    mockTypedSend.mockReset();
    mockAsk.mockReset();
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.splice(0).forEach((client) => client.clear());
  });

  const write = async (words: string) => {
    const box = (await screen.findByTestId('text-input')) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: words } });
    await act(async () => {
      fireEvent.submit(box.closest('form') as HTMLFormElement);
    });
    return box;
  };

  test('what is written goes to the card, not to a new turn', async () => {
    mockTypedSend.mockReturnValue(true);
    renderComposer({ submitting: false });
    const box = await write('manda');
    expect(mockTypedSend).toHaveBeenCalledWith('manda', expect.any(Function));
    expect(mockAsk).not.toHaveBeenCalled();
    expect(box).toHaveValue('');
  }, 30000);

  test('with no card waiting it is an ordinary message', async () => {
    mockTypedSend.mockReturnValue(false);
    renderComposer({ submitting: false });
    await write('ciao');
    expect(mockAsk).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'ciao' }),
      expect.anything(),
    );
  }, 30000);
});
