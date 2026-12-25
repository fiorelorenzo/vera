import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { renderHook } from '@testing-library/react';
import useUnifiedSidebarLinks from '../useUnifiedSidebarLinks';

let mockStartupConfig: Record<string, unknown> = {};
let mockInsightsAccess = true;
let mockSchedules: Array<{ unseenRuns?: number }> = [];
let mockScheduleAccess = true;
let mockWaiting = 0;
let mockQueueEntry = false;

jest.mock('librechat-data-provider/react-query', () => ({
  useUserKeyQuery: () => ({ data: { expiresAt: undefined } }),
}));
jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: {} }),
  useGetStartupConfig: () => ({ data: mockStartupConfig }),
  useInsightsAccessQuery: () => ({ data: { access: mockInsightsAccess }, isLoading: false }),
  useSchedulesQuery: () => ({ data: { schedules: mockSchedules } }),
}));
jest.mock('~/components/UnifiedSidebar/ConversationsSection', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/PublishedArtifacts/usePublishedArtifacts', () => ({
  useOpenArtifactsCount: () => 0,
}));
jest.mock('~/components/ApprovalLedger/useWaiting', () => ({
  useWaiting: () => ({ count: mockWaiting }),
}));
jest.mock('~/components/Code/Queue/useQueueEntry', () => ({
  __esModule: true,
  default: () => mockQueueEntry,
}));
jest.mock('~/hooks/Nav/useSideNavLinks', () => ({
  __esModule: true,
  default: () => [],
}));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'u1' } }),
  useHasAccess: () => mockScheduleAccess,
  useLocalize: () => (key: string, values?: Record<string, number>) =>
    values?.count != null ? `${key}:${values.count}` : key,
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <RecoilRoot>
    <MemoryRouter>{children}</MemoryRouter>
  </RecoilRoot>
);

const links = () => renderHook(() => useUnifiedSidebarLinks(), { wrapper }).result.current;
const ids = () =>
  renderHook(() => useUnifiedSidebarLinks(), { wrapper }).result.current.map((l) => l.id);

describe('useUnifiedSidebarLinks page entries', () => {
  it('carries on the approvals icon the number of things that wait, and says it', () => {
    mockStartupConfig = {};
    mockWaiting = 3;
    const entry = links().find((l) => l.id === 'approvals');
    expect(entry?.badge).toBe(3);
    expect(entry?.badgeLabel).toBe('com_ledger_nav_aria_other:3');
    mockWaiting = 0;
  });

  it('always offers the approval ledger and hides memory when the browser is off', () => {
    mockStartupConfig = {};
    const result = ids();
    expect(result).toContain('approvals');
    expect(result).not.toContain('memory-browser');
  });

  it('offers memory only when memoryBrowserEnabled is true', () => {
    mockStartupConfig = { memoryBrowserEnabled: true };
    expect(ids()).toEqual(expect.arrayContaining(['memory-browser', 'approvals']));
    mockStartupConfig = { memoryBrowserEnabled: false };
    expect(ids()).not.toContain('memory-browser');
  });

  it('offers Vera Code only with the feature on and to who has or may see its cards', () => {
    mockStartupConfig = { codeEnabled: true };
    expect(ids()).not.toContain('code');
    mockQueueEntry = true;
    expect(ids()).toContain('code');
    mockStartupConfig = {};
    expect(ids()).not.toContain('code');
    mockQueueEntry = false;
  });

  it('keeps the pages next to insights when insights is on', () => {
    mockStartupConfig = { memoryBrowserEnabled: true, insightsEnabled: true };
    expect(ids()).toEqual(expect.arrayContaining(['insights', 'memory-browser', 'approvals']));
  });

  it('offers Impostazioni to every signed-in person, in the common list and never in the administration group', () => {
    for (const config of [{}, { settingsEnabled: true }, { sections: [] }]) {
      mockStartupConfig = config;
      const entry = links().find((l) => l.id === 'tenant-settings');
      expect(entry).toBeDefined();
      expect(entry?.group).toBeUndefined();
    }
  });

  it("puts the entries only an administrator is given in a group of their own, below everyone's", () => {
    mockStartupConfig = {
      memoryBrowserEnabled: true,
      insightsEnabled: true,
      settingsEnabled: true,
    };
    mockInsightsAccess = true;
    const all = links();
    const admin = all.filter((l) => l.group === 'admin').map((l) => l.id);
    expect(admin).toEqual(['insights']);
    const firstAdmin = all.findIndex((l) => l.group === 'admin');
    expect(all.slice(firstAdmin).every((l) => l.group === 'admin')).toBe(true);
    expect(all.slice(0, firstAdmin).map((l) => l.id)).toEqual(
      expect.arrayContaining(['conversations', 'memory-browser', 'approvals', 'tenant-settings']),
    );
  });

  it('gives a member the common list and no administration entry at all', () => {
    mockStartupConfig = {
      memoryBrowserEnabled: true,
      insightsEnabled: true,
      settingsEnabled: true,
    };
    mockInsightsAccess = false;
    const all = links();
    expect(all.some((l) => l.group === 'admin')).toBe(false);
    expect(all.map((l) => l.id)).toEqual([
      'conversations',
      'memory-browser',
      'approvals',
      'tenant-settings',
    ]);
    mockInsightsAccess = true;
  });

  it('has no Connections entry: it is a section of Impostazioni', () => {
    mockStartupConfig = { settingsEnabled: true, sections: ['connections'] };
    expect(ids()).toEqual(['conversations', 'tenant-settings']);
    mockStartupConfig = { settingsEnabled: true };
    expect(ids()).not.toContain('connections');
  });

  it('hides memory, artifacts and approvals from a member whose role lists none of them', () => {
    mockStartupConfig = {
      memoryBrowserEnabled: true,
      artifactsEnabled: true,
      sections: ['skills', 'files'],
    };
    expect(ids()).toEqual(['conversations', 'tenant-settings']);
  });

  it('offers Files only where the deployment runs the workspace and the role lists the section', () => {
    mockStartupConfig = {};
    expect(ids()).not.toContain('workspace-files');
    mockStartupConfig = { sections: ['files'] };
    expect(ids()).not.toContain('workspace-files');
    mockStartupConfig = { workspaceFilesEnabled: true, sections: ['skills', 'approvals'] };
    expect(ids()).not.toContain('workspace-files');
    mockStartupConfig = { workspaceFilesEnabled: true, sections: ['files'] };
    expect(ids()).toEqual(['conversations', 'workspace-files', 'tenant-settings']);
    mockStartupConfig = { workspaceFilesEnabled: true, artifactsEnabled: true };
    expect(ids()).toEqual([
      'conversations',
      'workspace-files',
      'artifacts',
      'approvals',
      'tenant-settings',
    ]);
  });

  it('offers exactly the pages a role lists', () => {
    mockStartupConfig = {
      memoryBrowserEnabled: true,
      artifactsEnabled: true,
      sections: ['approvals', 'artifacts'],
    };
    expect(ids()).toEqual(['conversations', 'artifacts', 'approvals', 'tenant-settings']);
  });

  it('shows every page to a head that sends no list, and none the deployment did not mount', () => {
    mockStartupConfig = { memoryBrowserEnabled: true, artifactsEnabled: true };
    expect(ids()).toEqual([
      'conversations',
      'artifacts',
      'memory-browser',
      'approvals',
      'tenant-settings',
    ]);
    mockStartupConfig = { sections: ['memory', 'artifacts', 'approvals'] };
    expect(ids()).toEqual(['conversations', 'approvals', 'tenant-settings']);
  });

  describe('Chat pianificate', () => {
    afterEach(() => {
      mockSchedules = [];
      mockScheduleAccess = true;
    });

    it('is a page of the rail only where the deployment turns scheduled chats on and the role may use them', () => {
      mockStartupConfig = {};
      expect(ids()).not.toContain('schedules');
      mockStartupConfig = { interface: { schedules: false } };
      expect(ids()).not.toContain('schedules');
      mockStartupConfig = { interface: { schedules: { use: false } } };
      expect(ids()).not.toContain('schedules');
      mockStartupConfig = { interface: { schedules: { use: true } } };
      mockScheduleAccess = false;
      expect(ids()).not.toContain('schedules');
      mockScheduleAccess = true;
      expect(ids()).toContain('schedules');
    });

    it('stands before the approvals and carries the count of results nobody has opened', () => {
      mockStartupConfig = { interface: { schedules: { use: true } } };
      mockSchedules = [{ unseenRuns: 2 }, { unseenRuns: 0 }, { unseenRuns: 1 }, {}];
      const all = links();
      const entry = all.find((l) => l.id === 'schedules');
      expect(entry?.badge).toBe(3);
      expect(entry?.badgeTone).toBe('info');
      expect(entry?.badgeLabel).toBe('com_ui_schedules_nav_aria_other:3');
      expect(all.findIndex((l) => l.id === 'schedules')).toBeLessThan(
        all.findIndex((l) => l.id === 'approvals'),
      );
    });

    it('shows no count when every result has been opened', () => {
      mockStartupConfig = { interface: { schedules: { use: true } } };
      mockSchedules = [{ unseenRuns: 0 }];
      expect(links().find((l) => l.id === 'schedules')?.badge).toBe(0);
    });
  });
});
