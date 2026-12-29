import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@librechat/client';
import { CreateSkillForm, SkillForm } from '~/components/Skills/forms';
import { useHasAccess, useAuthContext, useLocalize } from '~/hooks';
import { PageShell } from '~/components/PageShell';
import { Loading } from '~/components/Loading';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import SkillsPage from './SkillsPage';
// TENANT-ONLY: the always-on rules, pinned above the list, open in their own page.
import RulesView from '~/components/Skills/library/RulesView';
import PersonRules from '~/components/Skills/library/PersonRules';
import useIsPerson from '~/utils/person';
import { RULES_PATH } from '~/components/Skills/library/model';

/**
 * The routes of the Skill page: the list with the open skill in its side panel (`/skills`, `/skills/:skillId`, on the shared frame), the always-on
 * rules (`/skills/rules`), and the two forms (`/skills/new`, `/skills/:skillId/edit`), which keep the whole width for their text.
 */
export default function SkillsView() {
  const { skillId } = useParams();
  const location = useLocation();
  const localize = useLocalize();
  const navigate = useNavigate();
  const { user, roles } = useAuthContext();

  const person = useIsPerson();
  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.USE,
  });
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });

  const isRules = location.pathname === RULES_PATH;
  const isCreate = location.pathname.endsWith('/new');
  const isEdit = location.pathname.endsWith('/edit');

  const rolesLoaded = user?.role != null && roles?.[user.role] != null;
  if (!rolesLoaded) {
    return (
      <main className="bg-presentation flex h-full w-full">
        <Loading label={localize('com_ui_loading')} />
      </main>
    );
  }

  /* TENANT-ONLY: somebody only in a team has no skills, and their profile and rules on this page. */
  if (person) {
    return (
      <PageShell width="wide" title={localize('com_skills_rules_title')}>
        <PersonRules />
      </PageShell>
    );
  }

  if (!hasAccess) {
    return <Navigate to="/c/new" replace />;
  }

  if (isCreate && !hasCreateAccess) {
    return <Navigate to="/skills" replace />;
  }

  if (isCreate) {
    return (
      <main className="bg-presentation flex h-full w-full flex-col overflow-y-auto">
        <MobileSidebarToggle />
        <CreateSkillForm />
      </main>
    );
  }

  if (isRules) {
    return (
      <PageShell
        width="wide"
        title={localize('com_skills_rules_title')}
        leading={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={localize('com_skills_back')}
            onClick={() => navigate('/skills')}
          >
            <ArrowLeft className="size-5" aria-hidden="true" />
          </Button>
        }
      >
        <RulesView />
      </PageShell>
    );
  }

  if (skillId && isEdit) {
    return (
      <main className="bg-presentation flex h-full w-full flex-col overflow-y-auto">
        <MobileSidebarToggle />
        <SkillForm skillId={skillId} />
      </main>
    );
  }

  return <SkillsPage skillId={skillId} />;
}

/** Sidebar reopen affordance for the two forms on a small screen, where the drawer is the only navigation. */
function MobileSidebarToggle() {
  return (
    <div className="flex shrink-0 items-center px-4 pt-3 md:hidden">
      <OpenSidebar />
    </div>
  );
}
