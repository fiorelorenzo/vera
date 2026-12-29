import { createBrowserRouter, Navigate, Outlet } from 'react-router-dom';
import {
  AcceptInvite,
  Login,
  VerifyEmail,
  Registration,
  ResetPassword,
  TwoFactorScreen,
  TwoFactorSetupScreen,
  RequestPasswordReset,
} from '~/components/Auth';
import { OAuthSuccess, OAuthError } from '~/components/OAuth';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { importWithRecovery } from '~/lib/assets/lazy';
import RouteErrorBoundary from './RouteErrorBoundary';
import ChannelLinkRoute from './ChannelLinkRoute';
/** TENANT-ONLY (see OutsideConsentRoute.tsx). Must never reach a pr/* branch. */
import OutsideConsentRoute from './OutsideConsentRoute';
import NotFound from './NotFound';
import StartupLayout from './Layouts/Startup';
import { codeSetupRoute } from './CodeSetup';
import LoginLayout from './Layouts/Login';
import dashboardRoutes from './Dashboard';
import WithRum from '~/lib/rum/WithRum';
import ArtifactUnavailableRoute from './ArtifactUnavailableRoute';
import BootScreen from '~/components/Boot/BootScreen';
import ShareEntry from './ShareEntry';
import ChatRoute from './ChatRoute';
import ConnectionsRedirect from './ConnectionsRedirect';
import Root from './Root';
import { GuestArtifact, GuestGuard, GuestHome, GuestLogin, GuestShell } from '~/components/Guest';
import PersonTitle from './PersonTitle';

const AuthLayout = () => (
  <AuthContextProvider>
    <WithRum>
      <Outlet />
      <PersonTitle />
    </WithRum>
  </AuthContextProvider>
);

const loadInlinePromptsView = () =>
  importWithRecovery(() => import('~/components/Prompts/layouts/InlinePromptsView')).then((m) => ({
    Component: m.default,
  }));

const loadSkillsView = () =>
  importWithRecovery(() => import('~/components/Skills/layouts/SkillsView')).then((m) => ({
    Component: m.default,
  }));

const loadInsightsView = () =>
  importWithRecovery(() => import('~/components/Insights')).then((m) => ({
    Component: m.default,
  }));

const loadWorkspaceFilesView = () =>
  import('~/components/WorkspaceFiles').then((m) => ({
    Component: m.default,
  }));

const loadAgentsView = () =>
  importWithRecovery(() => import('~/components/MyAgents')).then((m) => ({
    Component: m.default,
  }));

const loadFirstMinutes = () =>
  importWithRecovery(() => import('~/components/FirstMinutes')).then((m) => ({
    Component: () => (
      <GuestGuard>
        <m.default />
      </GuestGuard>
    ),
  }));

const loadGuideView = () =>
  importWithRecovery(() => import('~/components/Guide/GuideView')).then((m) => ({
    Component: m.default,
  }));

const loadApprovalLedgerView = () =>
  import('~/components/ApprovalLedger').then((m) => ({
    Component: m.default,
  }));

const loadCodeQueueView = () =>
  import('~/components/Code/Queue').then((m) => ({
    Component: m.default,
  }));

const loadSchedulesView = () =>
  import('~/components/Schedules').then((m) => ({
    Component: m.SchedulesView,
  }));

const loadTenantSettingsView = () =>
  import('~/components/TenantSettings').then((m) => ({
    Component: m.default,
  }));

const loadMemoryBrowserView = () =>
  import('~/components/MemoryBrowser').then((m) => ({
    Component: m.default,
  }));

const loadPublishedArtifactsView = () =>
  import('~/components/PublishedArtifacts').then((m) => ({
    Component: m.default,
  }));

const loadProjectsView = () =>
  importWithRecovery(() => import('~/components/Projects')).then((m) => ({
    Component: m.ProjectsView,
  }));

const loadProjectWorkspace = () =>
  importWithRecovery(() => import('~/components/Projects')).then((m) => ({
    Component: m.ProjectWorkspace,
  }));

const loadTeamPage = () =>
  importWithRecovery(() => import('~/components/Teams/TeamPage')).then((m) => ({
    Component: m.default,
  }));

/** These render messages (search results and reviewed conversations) or the agent marketplace,
 *  none of which a fresh chat shows, so they load when first visited; `ShareEntry` does the
 *  same for shared links. */
const loadResponseReview = () =>
  importWithRecovery(() => import('./ResponseReviewRoute')).then((m) => ({
    Component: m.default,
  }));

const loadSearch = () =>
  importWithRecovery(() => import('./Search')).then((m) => ({ Component: m.default }));

const baseEl = document.querySelector('base');
const baseHref = baseEl?.getAttribute('href') || '/';

export const router = createBrowserRouter(
  [
    {
      path: 'responses/:responseId/review',
      lazy: loadResponseReview,
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'channels/link',
      element: <ChannelLinkRoute />,
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'share/:shareId',
      element: <ShareEntry />,
      errorElement: <RouteErrorBoundary />,
    },
    /** A public artifact link that no longer opens lands here, signed in or not. */
    {
      path: 'artifact-unavailable',
      element: <ArtifactUnavailableRoute />,
      errorElement: <RouteErrorBoundary />,
    },
    {
      path: 'oauth',
      errorElement: <RouteErrorBoundary />,
      children: [
        {
          /** TENANT-ONLY: an app outside Vera asks to come in (`features.outside`). */
          path: 'interaction/:uid',
          element: <OutsideConsentRoute />,
        },
        {
          path: 'success',
          element: <OAuthSuccess />,
        },
        {
          path: 'error',
          element: <OAuthError />,
        },
      ],
    },
    {
      path: '/',
      element: <StartupLayout />,
      errorElement: <RouteErrorBoundary />,
      children: [
        {
          path: 'register',
          element: <Registration />,
        },
        {
          path: 'forgot-password',
          element: <RequestPasswordReset />,
        },
        {
          path: 'reset-password',
          element: <ResetPassword />,
        },
        {
          /** TENANT-ONLY: an invite or reset link an administrator made; the token is in the fragment. */
          path: 'invite',
          element: <AcceptInvite />,
        },
      ],
    },
    {
      path: 'verify',
      element: <VerifyEmail />,
      errorElement: <RouteErrorBoundary />,
    },
    {
      element: <AuthLayout />,
      errorElement: <RouteErrorBoundary />,
      children: [
        {
          errorElement: <RouteErrorBoundary />,
          children: [
            {
              path: '/',
              element: <LoginLayout />,
              children: [
                {
                  path: 'login',
                  element: <Login />,
                },
                {
                  /** TENANT-ONLY: the guest's sign-in, a password form whatever the installation signs its own people in with. */
                  path: 'login/guest',
                  element: <GuestLogin />,
                },
                {
                  path: 'login/2fa',
                  element: <TwoFactorScreen />,
                },
                {
                  path: 'login/2fa/setup',
                  element: <TwoFactorSetupScreen />,
                },
              ],
            },
            dashboardRoutes,
            codeSetupRoute,
            {
              /** TENANT-ONLY: the screens a new account walks before its first chat, with no rail. */
              path: 'welcome/:step?',
              lazy: loadFirstMinutes,
              hydrateFallbackElement: <BootScreen />,
            },
            {
              /** TENANT-ONLY: a guest's own pages (`docs/administer/multi-user.md`, "Guests"): what was shared with it, outside the app's layout. */
              path: 'guest',
              element: <GuestShell />,
              children: [
                { index: true, element: <GuestHome /> },
                { path: 'artifacts/:slug', element: <GuestArtifact /> },
              ],
            },
            {
              path: '/',
              element: (
                <GuestGuard>
                  <Root />
                </GuestGuard>
              ),
              /** A page's chunk still loading on a first visit shows the skeleton, not a blank page. */
              hydrateFallbackElement: <BootScreen />,
              children: [
                {
                  index: true,
                  element: <Navigate to="/c/new" replace={true} />,
                },
                {
                  path: 'c/:conversationId?',
                  element: <ChatRoute />,
                },
                {
                  path: 'search',
                  lazy: loadSearch,
                },
                {
                  path: 'prompts',
                  lazy: loadInlinePromptsView,
                },
                {
                  /** Prompts are created from a dialog, so there is no "new" page to land on */
                  path: 'prompts/new',
                  element: <Navigate to="/c/new" replace={true} />,
                },
                {
                  path: 'prompts/:promptId',
                  lazy: loadInlinePromptsView,
                },
                {
                  path: 'prompts/:promptId/edit',
                  lazy: loadInlinePromptsView,
                },
                {
                  path: 'skills',
                  lazy: loadSkillsView,
                },
                {
                  path: 'insights',
                  lazy: loadInsightsView,
                },
                {
                  path: 'schedules',
                  lazy: loadSchedulesView,
                },
                {
                  /** TENANT-ONLY: the person's agents, and their own version of the first. */
                  /* One route for the list and each agent, so the page stays and focus can follow. */
                  path: 'agents/:voiceId?',
                  lazy: loadAgentsView,
                },
                {
                  path: 'files/*',
                  lazy: loadWorkspaceFilesView,
                },
                {
                  /** TENANT-ONLY: the guide. */
                  path: 'guide/:door?/:page?',
                  lazy: loadGuideView,
                },
                {
                  path: 'approvals',
                  lazy: loadApprovalLedgerView,
                },
                {
                  /** TENANT-ONLY: Vera Code's queue. */
                  path: 'code',
                  lazy: loadCodeQueueView,
                },
                {
                  /** Connessioni is a section of Impostazioni: the old address and its `?tab=` and wizard links redirect. */
                  path: 'connections',
                  element: <ConnectionsRedirect />,
                },
                {
                  path: 'connections/*',
                  element: <ConnectionsRedirect />,
                },
                {
                  path: 'settings',
                  lazy: loadTenantSettingsView,
                },
                {
                  path: 'memory',
                  lazy: loadMemoryBrowserView,
                },
                {
                  path: 'artifacts',
                  lazy: loadPublishedArtifactsView,
                },
                {
                  path: 'artifacts/:slug',
                  lazy: loadPublishedArtifactsView,
                },
                {
                  path: 'skills/new',
                  lazy: loadSkillsView,
                },
                {
                  /** TENANT-ONLY: the always-on rules, the first entry of the skills list. */
                  path: 'skills/rules',
                  lazy: loadSkillsView,
                },
                {
                  path: 'skills/:skillId',
                  lazy: loadSkillsView,
                },
                {
                  path: 'skills/:skillId/edit',
                  lazy: loadSkillsView,
                },
                {
                  /** TENANT-ONLY: a team's page. */
                  path: 'teams/:teamId',
                  lazy: loadTeamPage,
                },
                {
                  path: 'projects',
                  lazy: loadProjectsView,
                },
                {
                  /** TENANT-ONLY: the person's own starting pages for new projects. */
                  path: 'projects/frame',
                  lazy: () =>
                    import('~/components/Projects/Pages/ProjectFramePage').then((m) => ({
                      Component: m.default,
                    })),
                },
                {
                  path: 'projects/:projectId',
                  lazy: loadProjectWorkspace,
                },
                {
                  /** An address that matches nothing: a calm page inside the frame, not the crash page. */
                  path: '*',
                  element: <NotFound />,
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  { basename: baseHref },
);
