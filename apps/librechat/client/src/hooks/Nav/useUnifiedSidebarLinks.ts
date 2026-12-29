import { useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import {
  BarChart3,
  Brain,
  CalendarClock,
  ClipboardCheck,
  FolderOpen,
  ListOrdered,
  MessagesSquare,
  ScrollText,
  Settings,
  Shapes,
  UserRound,
} from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useUserKeyQuery } from 'librechat-data-provider/react-query';
import { getConfigDefaults, getEndpointField } from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { NavLink } from '~/common';
import { useGetEndpointsQuery, useGetStartupConfig, useInsightsAccessQuery } from '~/data-provider';
import ConversationsSection from '~/components/UnifiedSidebar/ConversationsSection';
import { useOpenArtifactsCount } from '~/components/PublishedArtifacts/usePublishedArtifacts';
import useSchedulesEntry from '~/components/Schedules/useSchedulesEntry';
import useQueueEntry from '~/components/Code/Queue/useQueueEntry';
import { useWaiting } from '~/components/ApprovalLedger/useWaiting';
import useSideNavLinks from '~/hooks/Nav/useSideNavLinks';
import useTenantSections from '~/hooks/Nav/useTenantSections';
import { getRoutePanelLinks } from './routePanels';
import { useAuthContext, useLocalize } from '~/hooks';
import store from '~/store';
import { RULES_PATH } from '~/components/Skills/library/model';
import useIsPerson from '~/utils/person';

const defaultInterface = getConfigDefaults().interface;

export default function useUnifiedSidebarLinks() {
  const navigate = useNavigate();
  const localize = useLocalize();
  const location = useLocation();
  const { user } = useAuthContext();
  /** TENANT-ONLY: somebody only in a team has their profile and rules in the rail, and no page of agents. */
  const person = useIsPerson();
  /** Selector instead of the full conversation atom: the links only depend on
   * the endpoint, so parameter edits and other conversation writes stay out. */
  const endpoint = useRecoilValue(store.conversationEndpointByIndex(0)) ?? undefined;
  const { data: startupConfig } = useGetStartupConfig();
  const { data: endpointsConfig = {} as TEndpointsConfig } = useGetEndpointsQuery();

  const interfaceConfig = useMemo(
    () => startupConfig?.interface ?? defaultInterface,
    [startupConfig],
  );
  const insightsFeatureEnabled = startupConfig?.insightsEnabled === true;
  const isInsightsRoute = location.pathname.startsWith('/insights');
  /** Product patch: what the server says this person's role sees; a page the role lacks is not offered, and its
   * routes answer 403 whatever the rail shows. */
  const { sees } = useTenantSections();
  /** Product patch: the artifacts page's entry, only where the deployment mounts the artifacts. */
  const artifactsEnabled = startupConfig?.artifactsEnabled === true && sees('artifacts');
  /** Product patch: the memory browser page, only where the deployment mounts it. */
  const memoryBrowserEnabled = startupConfig?.memoryBrowserEnabled === true && sees('memory');
  /** Product patch: the Files page, only where the tenant runs the workspace and this role lists the `files` section. */
  const filesEnabled = startupConfig?.workspaceFilesEnabled === true && sees('files');
  const approvalsEnabled = sees('approvals');
  /** TENANT-ONLY: the agents page, where the installation has agents to talk to (the rail is never a guest's). */
  const agentsEnabled = !person && (startupConfig?.modelSpecs?.list?.length ?? 0) > 0;
  /** Product patch: Vera Code's queue, only with `features.code` on and for who has cards there or may see them. */
  const codeQueueShown = useQueueEntry() || location.pathname === '/code';
  const codeEnabled = startupConfig?.codeEnabled === true;
  const openArtifacts = useOpenArtifactsCount(artifactsEnabled && !!user);
  const { count: waiting } = useWaiting(artifactsEnabled && !!user);
  /** Chat pianificate: a page of the rail, with a count of the results the person has not opened. */
  const schedules = useSchedulesEntry(interfaceConfig);
  const { data: insightsAccess, isLoading: isInsightsAccessLoading } = useInsightsAccessQuery(
    user?.id,
    {
      enabled: !!user && insightsFeatureEnabled && !isInsightsRoute,
    },
  );

  const endpointType = useMemo(
    () => getEndpointField(endpointsConfig, endpoint, 'type'),
    [endpoint, endpointsConfig],
  );

  const userProvidesKey = useMemo(
    () => !!(endpointsConfig?.[endpoint ?? '']?.userProvide ?? false),
    [endpointsConfig, endpoint],
  );

  const { data: keyExpiry = { expiresAt: undefined } } = useUserKeyQuery(
    person ? '' : (endpoint ?? ''),
  );

  const keyProvided = useMemo(
    () => (userProvidesKey ? !!(keyExpiry.expiresAt ?? '') : true),
    [keyExpiry.expiresAt, userProvidesKey],
  );

  const allSideNavLinks = useSideNavLinks({
    keyProvided,
    endpoint,
    endpointType,
    interfaceConfig,
    endpointsConfig,
    includeHidePanel: false,
  });
  const sideNavLinks = useMemo(
    () => getRoutePanelLinks(location.pathname, allSideNavLinks),
    [location.pathname, allSideNavLinks],
  );

  const links = useMemo(() => {
    const conversationLink: NavLink = {
      title: 'com_ui_chat_history',
      label: '',
      icon: MessagesSquare,
      id: 'conversations',
      Component: ConversationsSection,
    };

    const artifactsLink: NavLink[] = artifactsEnabled
      ? [
          {
            title: 'com_artifacts_navigation',
            label: '',
            icon: Shapes,
            id: 'artifacts',
            badge: openArtifacts,
            badgeLabel: localize(
              openArtifacts === 1 ? 'com_artifacts_nav_aria_one' : 'com_artifacts_nav_aria_other',
              { count: openArtifacts },
            ),
            onClick: () => {
              if (location.pathname !== '/artifacts') {
                navigate('/artifacts');
              }
            },
          },
        ]
      : [];

    const agentsLink: NavLink[] = agentsEnabled
      ? [
          {
            title: 'com_ui_agents',
            label: '',
            icon: UserRound,
            id: 'my-agents',
            onClick: () => {
              if (!location.pathname.startsWith('/agents')) {
                navigate('/agents');
              }
            },
          },
        ]
      : [];

    const filesLink: NavLink[] = filesEnabled
      ? [
          {
            title: 'com_workspace_navigation',
            label: '',
            icon: FolderOpen,
            id: 'workspace-files',
            onClick: () => {
              if (!location.pathname.startsWith('/files')) {
                navigate('/files');
              }
            },
          },
        ]
      : [];

    const rulesLink: NavLink[] = person
      ? [
          {
            title: 'com_skills_rules_title',
            label: '',
            icon: ScrollText,
            id: 'my-rules',
            onClick: () => {
              if (location.pathname !== RULES_PATH) {
                navigate(RULES_PATH);
              }
            },
          },
        ]
      : [];

    /** The pages every signed-in person has; the approval ledger has no deployment switch (any signed-in user reads at
     * least their own rows). */
    const pageLinks: NavLink[] = [
      ...(memoryBrowserEnabled
        ? [
            {
              title: 'com_memory_navigation',
              label: '',
              icon: Brain,
              id: 'memory-browser',
              onClick: () => {
                if (!location.pathname.startsWith('/memory')) {
                  navigate('/memory');
                }
              },
            } as NavLink,
          ]
        : []),
      ...(schedules.enabled
        ? [
            {
              title: 'com_ui_schedules',
              label: '',
              icon: CalendarClock,
              id: 'schedules',
              badge: schedules.unseen,
              badgeTone: 'info',
              badgeLabel: localize(
                schedules.unseen === 1
                  ? 'com_ui_schedules_nav_aria_one'
                  : 'com_ui_schedules_nav_aria_other',
                { count: schedules.unseen },
              ),
              onClick: () => {
                if (!location.pathname.startsWith('/schedules')) {
                  navigate('/schedules');
                }
              },
            } as NavLink,
          ]
        : []),
      ...(codeEnabled && codeQueueShown
        ? [
            {
              title: 'com_code_queue_title',
              label: '',
              icon: ListOrdered,
              id: 'code',
              onClick: () => {
                if (location.pathname !== '/code') {
                  navigate('/code');
                }
              },
            } as NavLink,
          ]
        : []),
      ...(approvalsEnabled
        ? [
            {
              title: 'com_ledger_navigation',
              label: '',
              icon: ClipboardCheck,
              id: 'approvals',
              badge: waiting,
              badgeLabel: localize(
                waiting === 1 ? 'com_ledger_nav_aria_one' : 'com_ledger_nav_aria_other',
                { count: waiting },
              ),
              onClick: () => {
                if (!location.pathname.startsWith('/approvals')) {
                  navigate('/approvals');
                }
              },
            } as NavLink,
          ]
        : []),
      /** Impostazioni: one page for everyone, the person's own sections and, for an administrator, the Amministrazione group inside it.
       * Connections moved into it, so it is the last of the common list and never of the administration group. */
      {
        title: 'com_tenant_settings_title',
        label: '',
        icon: Settings,
        id: 'tenant-settings',
        onClick: () => {
          if (!location.pathname.startsWith('/settings')) {
            navigate('/settings');
          }
        },
      } as NavLink,
    ];

    /** The administration group: what only a person who holds an administration capability is given. Each entry
     * is shown on what the server answered for this person (the Settings service's `/state` for `settings.read`, the
     * insights access route for insights), so a member's sidebar is the list above and nothing else. */
    const showInsights =
      insightsFeatureEnabled &&
      (isInsightsRoute || isInsightsAccessLoading || insightsAccess?.access === true);
    const adminLinks: NavLink[] = [
      ...(showInsights
        ? [
            {
              title: 'com_insights_navigation',
              label: '',
              icon: BarChart3,
              id: 'insights',
              group: 'admin',
              disabled: !isInsightsRoute && isInsightsAccessLoading,
              onClick: () => {
                if (!location.pathname.startsWith('/insights')) {
                  navigate('/insights');
                }
              },
            } as NavLink,
          ]
        : []),
    ];

    return [
      conversationLink,
      ...sideNavLinks,
      ...agentsLink,
      ...rulesLink,
      ...filesLink,
      ...artifactsLink,
      ...pageLinks,
      ...adminLinks,
    ];
  }, [
    person,
    agentsEnabled,
    artifactsEnabled,
    filesEnabled,
    memoryBrowserEnabled,
    approvalsEnabled,
    codeEnabled,
    codeQueueShown,
    waiting,
    schedules.enabled,
    schedules.unseen,
    localize,
    openArtifacts,
    insightsAccess?.access,
    insightsFeatureEnabled,
    isInsightsAccessLoading,
    isInsightsRoute,
    location.pathname,
    navigate,
    sideNavLinks,
  ]);

  return links;
}
