import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import Landing from '../Landing';

let mockConversation: Record<string, unknown> | null = null;
let mockAgentsMap: Record<string, any> | undefined;
let mockAssistantMap: Record<string, any> | undefined;
let mockInterfaceConfig: Record<string, unknown> = {};

let mockMatters: { line: { text: string; about: string[] } | null } | undefined;
jest.mock('librechat-data-provider', () => ({
  EModelEndpoint: {
    azureOpenAI: 'azureOpenAI',
    openAI: 'openAI',
  },
}));

jest.mock('@librechat/client', () => ({
  BirthdayIcon: () => <span data-testid="birthday-icon" />,
  TooltipAnchor: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

jest.mock('~/Providers', () => ({
  useChatContext: () => ({ conversation: mockConversation }),
  useAgentsMapContext: () => mockAgentsMap,
  useAssistantsMapContext: () => mockAssistantMap,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { interface: mockInterfaceConfig } }),
  useGetEndpointsQuery: () => ({ data: {} }),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: undefined }),
  useGreeting: () => 'Welcome',
  useLocalize: () => (key: string) => {
    const translations: Record<string, string> = {
      com_agents_contact: 'Contact',
      com_agents_no_contact_available: 'No contact available',
      com_ui_temporary: 'Temporary Chat',
      com_ui_temporary_description:
        "This chat won't appear in your history and will be deleted automatically.",
    };
    return translations[key] || key;
  },
}));

jest.mock('~/utils', () => ({
  CONFIG_HTML_MEDIA_ATTR: {},
  CONFIG_HTML_MEDIA_TAGS: [],
  cn: (...classes: string[]) => classes.filter(Boolean).join(' '),
  createConfigHtmlSanitizer: () => (html: string) => html,
  getIconEndpoint: ({ endpoint }: { endpoint: string }) => endpoint,
  getModelSpec: () => undefined,
  getEntity: ({
    endpoint,
    agentsMap,
    assistantMap,
    agent_id,
    assistant_id,
  }: {
    endpoint: string;
    agentsMap?: Record<string, any>;
    assistantMap?: Record<string, any>;
    agent_id?: string;
    assistant_id?: string;
  }) => {
    if (endpoint === 'agents' && agent_id != null) {
      return { entity: agentsMap?.[agent_id], isAgent: true, isAssistant: false };
    }
    if (assistant_id != null) {
      return { entity: assistantMap?.[assistant_id], isAgent: false, isAssistant: true };
    }
    return { entity: undefined, isAgent: false, isAssistant: false };
  },
}));

let mockFaceOnLanding = false;
let mockRoot: string | undefined;
jest.mock('~/components/Face', () => ({
  useIsRootVoice: (agentId?: string) => agentId === mockRoot,
  useVoiceLook: () => (mockFaceOnLanding ? { look: { character: 'bob' } } : undefined),
  VoiceAvatar: ({ fallback }: { fallback: React.ReactNode }) => (
    <span data-testid="landing-face">{fallback}</span>
  ),
}));

jest.mock('~/components/Chat/StillMissing', () => () => null);
jest.mock('~/components/Teams/TeamInvitations', () => () => null);
jest.mock('~/components/FirstMinutes/account', () => ({
  useFirstChatGreeting: () => mockFirstChatGreeting,
}));
let mockFirstChatGreeting: string | undefined;
jest.mock('~/components/Chat/Input/ConversationStarters', () => () => null);
jest.mock('~/components/Chat/Initiative/Initiative', () => () => null);
jest.mock('~/components/Chat/Initiative/HeldMatters', () => () => null);
jest.mock('~/components/Chat/Initiative/matterRows', () => ({
  useMatters: () => mockMatters,
  useOpenMatter: () => {},
}));
jest.mock('~/components/Endpoints/ConvoIcon', () => () => <span data-testid="convo-icon" />);

function renderLanding({ isTemporary = false }: { isTemporary?: boolean } = {}) {
  return render(
    <RecoilRoot>
      <ChatSettingsContext.Provider value={{ ...defaultChatSettings, isTemporary }}>
        <Landing centerFormOnLanding={false} />
      </ChatSettingsContext.Provider>
    </RecoilRoot>,
  );
}

describe('Landing heading', () => {
  beforeEach(() => {
    mockConversation = null;
    mockAgentsMap = undefined;
    mockAssistantMap = undefined;
  });

  it('names the selected voice with no description and no contact line', () => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'agent-1',
    };
    mockAgentsMap = {
      'agent-1': {
        id: 'agent-1',
        name: 'Portal Remote Agent',
        description: 'Remote Agent Showcase',
        owner_contact: { name: 'Owner User' },
      },
    };

    renderLanding();

    expect(screen.getByText('Portal Remote Agent')).toBeInTheDocument();
    // Neither the voice's description nor its contact is on the new chat screen.
    expect(screen.queryByText('Remote Agent Showcase')).not.toBeInTheDocument();
    expect(screen.queryByText('Contact:')).not.toBeInTheDocument();
    expect(screen.queryByText('Owner User')).not.toBeInTheDocument();
  });

  it('holds the heading while the voices have not loaded, instead of greeting and then renaming', () => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'agent-1',
    };
    mockAgentsMap = undefined;

    renderLanding();

    expect(screen.queryByText('Welcome')).not.toBeInTheDocument();
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('landing-identity-pending').length).toBeGreaterThan(0);
  });

  it('greets nobody while the chat is not set up, since who will answer is not known', () => {
    mockConversation = null;

    renderLanding();

    expect(screen.queryByText('Welcome')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('landing-identity-pending').length).toBeGreaterThan(0);
  });

  it('names the voice as soon as the voices load, with no greeting in between', () => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'agent-1',
    };
    mockAgentsMap = { 'agent-1': { id: 'agent-1', name: 'Portal Remote Agent' } };

    renderLanding();

    expect(screen.getByText('Portal Remote Agent')).toBeInTheDocument();
    expect(screen.queryByText('Welcome')).not.toBeInTheDocument();
    expect(screen.queryByTestId('landing-identity-pending')).not.toBeInTheDocument();
  });
});

describe("Vera's opening line", () => {
  beforeEach(() => {
    mockConversation = { endpoint: 'agents', agent_id: 'agent-1' };
    mockAgentsMap = { 'agent-1': { id: 'agent-1', name: 'Portal Remote Agent' } };
  });
  afterEach(() => {
    mockMatters = undefined;
  });

  afterAll(() => {
    mockRoot = undefined;
  });

  it("takes the root voice's heading, with nothing under it", () => {
    mockRoot = 'agent-1';
    mockMatters = { line: { text: 'You are in two places at eleven.', about: ['a'] } };
    renderLanding();
    expect(screen.getByText('You are in two places at eleven.')).toBeInTheDocument();
    expect(screen.queryByText(/com_ui_matter/)).not.toBeInTheDocument();
    expect(screen.queryByText('Portal Remote Agent')).not.toBeInTheDocument();
  });

  it('does not take the heading of another voice, and is not shown in a temporary chat', () => {
    mockRoot = 'agent-2';
    mockMatters = { line: { text: 'You are in two places at eleven.', about: ['a'] } };
    renderLanding();
    expect(screen.getByText('Portal Remote Agent')).toBeInTheDocument();
    mockRoot = 'agent-1';
    renderLanding({ isTemporary: true });
    expect(screen.queryByText('You are in two places at eleven.')).not.toBeInTheDocument();
  });
});

describe('Landing temporary chat empty state', () => {
  beforeEach(() => {
    mockConversation = null;
    mockAgentsMap = undefined;
    mockAssistantMap = undefined;
  });

  it('replaces the greeting with the temporary chat explanation', () => {
    renderLanding({ isTemporary: true });

    expect(screen.getByText('Temporary Chat')).toBeInTheDocument();
    expect(
      screen.getByText("This chat won't appear in your history and will be deleted automatically."),
    ).toBeInTheDocument();
    expect(screen.queryByText('Welcome')).not.toBeInTheDocument();
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
  });

  it('hides the agent identity while temporary', () => {
    mockConversation = {
      endpoint: 'agents',
      agent_id: 'agent-1',
    };
    mockAgentsMap = {
      'agent-1': {
        id: 'agent-1',
        name: 'Portal Remote Agent',
        description: 'Remote Agent Showcase',
        owner_contact: { name: 'Owner User' },
      },
    };

    renderLanding({ isTemporary: true });

    expect(screen.getByText('Temporary Chat')).toBeInTheDocument();
    expect(screen.queryByText('Portal Remote Agent')).not.toBeInTheDocument();
    expect(screen.queryByText('Remote Agent Showcase')).not.toBeInTheDocument();
  });

  it('keeps the normal greeting when temporary chat is off', () => {
    mockConversation = { endpoint: 'openAI' };
    renderLanding();

    expect(screen.getByText('Welcome')).toBeInTheDocument();
    expect(screen.queryByText('Temporary Chat')).not.toBeInTheDocument();
    expect(screen.getByTestId('convo-icon')).toBeInTheDocument();
  });
});

describe('Landing face', () => {
  beforeEach(() => {
    mockConversation = { endpoint: 'agents', agent_id: 'agent-1', iconURL: '/images/root.png' };
    mockAgentsMap = { 'agent-1': { id: 'agent-1', name: 'Vera' } };
    mockAssistantMap = undefined;
  });
  afterEach(() => {
    mockFaceOnLanding = false;
  });

  it('draws a voice with a look as a large face above its name, stacked', () => {
    mockFaceOnLanding = true;
    const { container } = renderLanding();
    expect(screen.getByTestId('landing-face')).toBeInTheDocument();
    expect(container.querySelector('[class*="size-(--landing-face)"]')).not.toBeNull();
    expect(container.querySelector('.md\\:flex-row')).toBeNull();
  });

  it('keeps a voice with no look its own icon, small and beside the name', () => {
    const { container } = renderLanding();
    expect(screen.queryByTestId('landing-face')).not.toBeInTheDocument();
    expect(screen.getByTestId('convo-icon')).toBeInTheDocument();
    expect(container.querySelector('[class*="size-(--landing-face)"]')).toBeNull();
  });

  it('never replaces the temporary chat glyph', () => {
    mockFaceOnLanding = true;
    renderLanding({ isTemporary: true });
    expect(screen.queryByTestId('landing-face')).not.toBeInTheDocument();
  });
});

describe('Landing heading by deployment setting', () => {
  beforeEach(() => {
    mockInterfaceConfig = {};
    mockConversation = { endpoint: 'agents', agent_id: 'agent-1' };
    mockAgentsMap = {
      'agent-1': { id: 'agent-1', name: 'Data Analyst', description: 'Answers SQL questions' },
    };
    mockAssistantMap = undefined;
  });

  it('heads the welcome screen with the selected agent name by default', () => {
    renderLanding();

    expect(screen.getByText('Data Analyst')).toBeInTheDocument();
    expect(screen.queryByText('Welcome')).not.toBeInTheDocument();
  });

  it('greets the user instead when the deployment opts into the greeting heading', () => {
    mockInterfaceConfig = { landingHeading: 'greeting' };

    renderLanding();

    expect(screen.getByText('Welcome')).toBeInTheDocument();
    expect(screen.queryByText('Data Analyst')).not.toBeInTheDocument();
    /* A voice's own description is not shown on the new chat screen. */
    expect(screen.queryByText('Answers SQL questions')).not.toBeInTheDocument();
    expect(screen.getByTestId('convo-icon')).toBeInTheDocument();
  });

  it('uses the configured welcome as the greeting heading', () => {
    mockInterfaceConfig = { landingHeading: 'greeting', customWelcome: 'Hello there' };

    renderLanding();

    expect(screen.getByText('Hello there')).toBeInTheDocument();
    expect(screen.queryByText('Data Analyst')).not.toBeInTheDocument();
  });
});
