import { renderHook } from '@testing-library/react';
import useSideNavLinks from '../useSideNavLinks';

let mockSections: string[] | undefined;
let mockOneBuilder = false;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { sections: mockSections, ...(mockOneBuilder && { ownAgents: true }) },
  }),
}));
jest.mock('@librechat/client', () => ({
  MCPIcon: () => null,
  AttachmentIcon: () => null,
  OpenAIMinimalIcon: () => null,
}));
/** The role's own bits are all held: what is under test is the section list on top of them. */
jest.mock('~/hooks', () => ({
  useAgentCapabilities: () => ({ skillsEnabled: true }),
  useGetAgentsConfig: () => ({ agentsConfig: { capabilities: [] } }),
  useHasAccess: () => true,
}));
for (const panel of [
  '~/components/SidePanel/Agents/AgentPanelSwitch',
  '~/components/SidePanel/Bookmarks/BookmarkPanel',
  '~/components/SidePanel/Builder/PanelSwitch',
  '~/components/SidePanel/Parameters/Panel',
]) {
  jest.mock(panel, () => ({ __esModule: true, default: () => null }));
}
jest.mock('~/components/Prompts', () => ({ PromptsAccordion: () => null }));
jest.mock('~/components/Skills', () => ({ SkillsAccordion: () => null }));

const endpointsConfig = { agents: { disableBuilder: false } } as never;
const rail = () =>
  renderHook(() =>
    useSideNavLinks({
      keyProvided: true,
      endpointsConfig,
      interfaceConfig: { schedules: { use: true } } as never,
      includeHidePanel: false,
    }),
  )
    .result.current.map((link) => link.id)
    /** Prompts and bookmarks are no section: the mocked bits above hold them for everyone. */
    .filter((id) => id !== 'prompts' && id !== 'bookmarks');

/**
 * The head answers which sections of the rail this person's role lists. A section the role lacks is not in the rail,
 * whatever bits the role document holds.
 */
describe('useSideNavLinks and the role’s sections', () => {
  it('shows every panel the role’s bits allow when the head sends no list', () => {
    mockSections = undefined;
    expect(rail()).toEqual(expect.arrayContaining(['agents', 'skills']));
  });

  it('never draws Chat pianificate as a panel: it is a page of the rail with its own entry', () => {
    mockSections = undefined;
    expect(rail()).not.toContain('schedules');
  });

  it('never draws LibreChat’s own memories panel: the product has one memory, on the /memory page', () => {
    mockSections = undefined;
    expect(rail()).not.toContain('memories');
    mockSections = ['memory'];
    expect(rail()).not.toContain('memories');
  });

  it('leaves out the panels of the sections a member lacks and keeps the ones it holds', () => {
    mockSections = ['files', 'skills'];
    const ids = rail();
    expect(ids).toContain('skills');
    expect(ids).not.toContain('agents');
  });

  it('never draws the MCP builder: connectors are added on the Connections page, whatever the sections', () => {
    for (const sections of [undefined, ['connections'], ['agents', 'connections', 'files'], []]) {
      mockSections = sections;
      expect(rail()).not.toContain('mcp-builder');
    }
  });

  it('draws the old builder nowhere where there is one builder, whatever the role lists', () => {
    mockOneBuilder = true;
    for (const sections of [undefined, ['agents'], ['agents', 'skills']]) {
      mockSections = sections;
      expect(rail()).not.toContain('agents');
    }
    mockOneBuilder = false;
  });

  it('offers the builder only to a role that lists agents', () => {
    mockSections = ['connections'];
    expect(rail()).toEqual([]);
    mockSections = ['agents'];
    expect(rail()).toEqual(['agents']);
    mockSections = [];
    expect(rail()).toEqual([]);
  });
});
