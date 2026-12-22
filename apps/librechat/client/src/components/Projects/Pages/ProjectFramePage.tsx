import { ArrowLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@librechat/client';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import { usePagePhone } from '~/components/PageShell';
import { useLocalize } from '~/hooks';
import PagesPanel from './PagesPanel';

/** The person's own frame: the pages their new projects start from, edited like a project's. */
export default function ProjectFramePage() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const isPhone = usePagePhone();
  return (
    <main className="bg-presentation text-text-primary flex h-full min-h-0 min-w-0 flex-col">
      <header className="border-border-light flex h-14 shrink-0 items-center gap-2 border-b px-4 md:px-6">
        {isPhone ? <OpenSidebar className="size-11 shrink-0" /> : null}
        <Button
          type="button"
          variant="section-action"
          size="sm"
          onClick={() => navigate('/projects')}
        >
          <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
          {localize('com_ui_all_projects')}
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4 md:px-6">
        <div>
          <h1 className="text-xl font-semibold">{localize('com_ui_project_frame')}</h1>
          <p className="text-text-secondary text-sm">{localize('com_ui_project_frame_help')}</p>
        </div>
        <div className="min-h-0 flex-1">
          <PagesPanel projectId="frame" stacked={isPhone} />
        </div>
      </div>
    </main>
  );
}
