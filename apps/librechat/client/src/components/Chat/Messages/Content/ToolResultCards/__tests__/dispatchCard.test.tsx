import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { QueryKeys } from 'librechat-data-provider';
import { ChatContext } from '~/Providers/ChatContext';
import { AuthContext } from '~/hooks/AuthContext';
import { runsOfConversationKey } from '~/hooks/useTenantRunPanel';
import { StructuredResultsProvider } from '~/components/Chat/Agents/StructuredResults';
import { collectToolResultCards, hasToolResultCard, parseToolResultCard } from '../index';
import { ToolResultCard, ToolResultCards } from '../ToolResultCard';

jest.mock('~/hooks', () => {
  // The real English strings, interpolated the way i18next does, so an assertion reads like the screen.
  const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, string>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) => options?.[name] ?? ''),
  };
});
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' } }),
}));

const CONV = '11111111-1111-4111-8111-111111111111';
const ISSUE = 'issue_mcp_dispatch';
const TASK = 'repo_task_mcp_dispatch';
const OUTPUT = JSON.stringify({
  runId: 'r-1',
  identifier: 'LOR-1',
  branch: 'agent/lor-1',
});

describe('the dispatch tools have a card', () => {
  it.each([ISSUE, TASK])('%s is a tool a card exists for', (name) => {
    expect(hasToolResultCard(name)).toBe(true);
  });

  it('does not extend to the other tools of the dispatch server, or to a lookalike', () => {
    expect(hasToolResultCard('dispatch_status_mcp_dispatch')).toBe(false);
    expect(hasToolResultCard('send_message_mcp_dispatch')).toBe(false);
    expect(hasToolResultCard('xdispatch_issue_mcp_dispatch')).toBe(false);
    expect(hasToolResultCard('dispatch_issue')).toBe(false);
    expect(hasToolResultCard(undefined)).toBe(false);
    expect(hasToolResultCard(null)).toBe(false);
  });

  it('keeps the cards that existed', () => {
    expect(hasToolResultCard('list_issues_mcp_linear-fiorelorenzo')).toBe(true);
    expect(hasToolResultCard('web_search')).toBe(false);
  });

  it.each([ISSUE, TASK])(
    '%s is not parsed from its output: the launch card reads the call itself',
    (name) => {
      expect(parseToolResultCard(name, OUTPUT)).toBeNull();
      expect(parseToolResultCard(name, '')).toBeNull();
      expect(parseToolResultCard(name, undefined)).toBeNull();
    },
  );
});

function mountCard(
  name: string,
  { callId = 'call_1', attachments = [] as unknown[], output = OUTPUT as string | undefined } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], { dispatchEnabled: true });
  client.setQueryData(runsOfConversationKey(CONV), [
    {
      identifier: 'LOR-1',
      kind: 'issue',
      repo: 'assistant',
      subject: 'Live subject',
      state: 'running',
      waitingOn: null,
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      conversationId: CONV,
    },
  ]);
  return render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={{ token: 'tok' } as never}>
          <ChatContext.Provider value={{ conversation: { conversationId: CONV } } as never}>
            <StructuredResultsProvider attachments={attachments as never}>
              <ToolResultCard name={name} output={output} callId={callId} />
            </StructuredResultsProvider>
          </ChatContext.Provider>
        </AuthContext.Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
}

const structured = (toolCallId: string, identifier: string) => ({
  type: 'structured_content',
  toolCallId,
  structured_content: {
    identifier,
    title: `Start of ${identifier}`,
    conversationId: CONV,
  },
});

describe('ToolResultCard with a start tool', () => {
  it.each([ISSUE, TASK])(
    '%s draws the launch card from the structured result of its call id',
    (name) => {
      mountCard(name, { callId: 'call_7', attachments: [structured('call_7', 'LOR-7')] });
      expect(screen.getByTestId('agent-launch-card')).toBeInTheDocument();
      expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Start of LOR-7');
    },
  );

  it('does not borrow the structured result of another call', () => {
    mountCard(ISSUE, {
      callId: 'call_7',
      attachments: [structured('call_8', 'LOR-8')],
      output: 'no run here',
    });
    expect(screen.queryByTestId('agent-launch-card')).not.toBeInTheDocument();
  });

  it('falls back to the text output for a message saved without structured content', () => {
    mountCard(ISSUE, { callId: 'call_7' });
    expect(screen.getByTestId('agent-launch-card')).toBeInTheDocument();
    // The list has the run, so the live subject is what the card shows.
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Live subject');
  });

  it('draws the card even when the tool returned no text at all', () => {
    mountCard(ISSUE, {
      callId: 'call_7',
      attachments: [structured('call_7', 'LOR-1')],
      output: undefined,
    });
    expect(screen.getByTestId('agent-launch-card')).toBeInTheDocument();
  });

  it('draws nothing for another tool, whatever its output looks like', () => {
    mountCard('dispatch_status_mcp_dispatch', {
      callId: 'call_7',
      attachments: [structured('call_7', 'LOR-7')],
    });
    expect(screen.queryByTestId('agent-launch-card')).not.toBeInTheDocument();
  });
});

describe('a group that hoists its cards', () => {
  const call = (name: string, id: string | undefined, output: string, runStepStatus?: string) => ({
    type: 'tool_call',
    tool_call: { id, name, output, ...(runStepStatus ? { runStepStatus } : {}) },
  });

  it('collects a finished start call with its id, so the card can find its structured result', () => {
    const items = collectToolResultCards([
      call(ISSUE, 'call_7', OUTPUT),
      call('web_search', 'call_8', '{}'),
      call(TASK, 'call_9', OUTPUT, 'failed'),
      call(TASK, 'call_10', ''),
    ] as never);
    expect(items).toEqual([{ key: 'call_7', name: ISSUE, output: OUTPUT }]);
  });

  it('draws the hoisted card from the structured result of that call id', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData([QueryKeys.startupConfig, true, 'default'], { dispatchEnabled: true });
    client.setQueryData(runsOfConversationKey(CONV), []);
    render(
      <RecoilRoot>
        <QueryClientProvider client={client}>
          <AuthContext.Provider value={{ token: 'tok' } as never}>
            <ChatContext.Provider value={{ conversation: { conversationId: CONV } } as never}>
              <StructuredResultsProvider attachments={[structured('call_7', 'LOR-7')] as never}>
                <ToolResultCards items={[{ key: 'call_7', name: ISSUE, output: OUTPUT }]} />
              </StructuredResultsProvider>
            </ChatContext.Provider>
          </AuthContext.Provider>
        </QueryClientProvider>
      </RecoilRoot>,
    );
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Start of LOR-7');
  });
});
