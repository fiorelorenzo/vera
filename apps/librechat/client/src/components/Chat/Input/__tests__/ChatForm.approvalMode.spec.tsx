import React, { useMemo, useState } from 'react';
import { getDefaultStore, useAtom } from 'jotai';
import { filesFamily, isSubmittingFamily, resetSubmitting } from '@librechat/chat/react';
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { useForm } from 'react-hook-form';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { cleanup, render, screen } from '@testing-library/react';
import { BrowserRouter as Router } from 'react-router-dom';
import { QueryKeys, EModelEndpoint } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TFile, TConversation } from 'librechat-data-provider';
import type { ChatFormValues } from '~/common';
import { ChatContext, ChatFormProvider } from '~/Providers';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { SteerHostTestProvider } from 'test/steerHost';
import ChatForm from '../ChatForm';

jest.mock('~/hooks/Agents/useCodeApprovalMode', () => ({
  __esModule: true,
  ...jest.requireActual('~/hooks/Agents/useCodeApprovalMode'),
  default: () => ({
    available: true,
    modes: ['ask', 'acceptEdits'],
    selected: 'ask',
    readInputs: () => ({ conversation: null, reachable: { agents: [], complete: true } }),
  }),
}));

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
        ask: () => undefined,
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
                <Harness />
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

describe('ChatForm code approval mode', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  // The providers fetch (startup config, user, ...) against a server that is not there. A request still in flight when the
  // test file ends fails after jsdom is gone, and the request layer reads `window.location` while handling that failure:
  // jest then logs "Cannot log after tests are done" into whichever suite runs next and the process exits 1 although every
  // test passed. Unmount, cancel and drop everything before the file ends.
  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.splice(0).forEach((client) => client.clear());
  });

  test('keeps the mode selector usable while a run is in flight', async () => {
    renderComposer({ submitting: true });

    expect(await screen.findByTestId('code-approval-mode')).toBeEnabled();
  }, 20000);

  test('keeps the mode selector usable between runs', async () => {
    renderComposer({ submitting: false });

    expect(await screen.findByTestId('code-approval-mode')).toBeEnabled();
  }, 20000);

  test('lets the controls wrap on a phone but keeps the send button on the first line (LOR-729, LOR-755)', async () => {
    renderComposer({ submitting: false });

    const mode = await screen.findByTestId('code-approval-mode');
    // The chips wrap among themselves; the mode selector sits with the send button in the end group, which never wraps.
    const chips = screen
      .getAllByRole('list', { hidden: true })
      .find((list) => list.classList.contains('min-w-0')) as HTMLElement;
    expect(chips).toBeDefined();
    expect(chips).toHaveClass('flex-wrap');
    expect(chips).not.toHaveClass('max-sm:flex-nowrap');
    const controls = mode.closest('.shrink-0');
    expect(controls).not.toBeNull();
    expect(controls).not.toHaveClass('flex-wrap');
    expect(controls?.contains(screen.getByTestId('send-button'))).toBe(true);
    expect(chips.contains(mode)).toBe(false);
    expect(chips.contains(screen.getByTestId('send-button'))).toBe(false);
  }, 20000);
});
