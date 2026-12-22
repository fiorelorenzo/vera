import { useEffect, useId, useMemo } from 'react';
import { Dropdown, Label } from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import { useProjectsInfiniteQuery, useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

/** TENANT-ONLY: the projects one may sit under, which leaves out itself and everything already under it. */
export function parentCandidates(
  projects: readonly TChatProject[],
  selfId?: string,
): TChatProject[] {
  if (!selfId) {
    return [...projects];
  }
  const under = new Set([selfId]);
  let grown = true;
  while (grown) {
    grown = false;
    for (const project of projects) {
      if (
        !under.has(project._id) &&
        project.parentProjectId &&
        under.has(project.parentProjectId)
      ) {
        under.add(project._id);
        grown = true;
      }
    }
  }
  return projects.filter((project) => !under.has(project._id));
}

type ProjectParentFieldProps = {
  value: string | null;
  onChange: (value: string | null) => void;
  /** The project being moved; absent for one being created. */
  projectId?: string;
  disabled?: boolean;
};

/** TENANT-ONLY: where a project sits. Offered only where projects keep pages (`features.projects`). */
export default function ProjectParentField(props: ProjectParentFieldProps) {
  const { data: startupConfig } = useGetStartupConfig();
  return startupConfig?.projectPagesEnabled === true ? <ParentPicker {...props} /> : null;
}

function ParentPicker({ value, onChange, projectId, disabled }: ProjectParentFieldProps) {
  const localize = useLocalize();
  const labelId = useId();
  const { data, hasNextPage, isFetchingNextPage, isError, fetchNextPage } =
    useProjectsInfiniteQuery({
      sortBy: 'name',
      sortDirection: 'asc',
      limit: 100,
    });
  /** A list page holds at most 100: the rest are fetched too, so any project can be picked. */
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) {
      void fetchNextPage();
    }
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  const options = useMemo(() => {
    const projects = data?.pages.flatMap((page) => page.projects) ?? [];
    return [
      { value: '', label: localize('com_ui_project_parent_none') },
      ...parentCandidates(projects, projectId).map((project) => ({
        value: project._id,
        label: project.name,
      })),
    ];
  }, [data, projectId, localize]);

  return (
    <div className="space-y-2">
      <Label id={labelId} className="text-sm font-medium">
        {localize('com_ui_project_parent')}
      </Label>
      <Dropdown
        value={value ?? ''}
        onChange={(next) => onChange(next === '' ? null : next)}
        options={options}
        disabled={disabled}
        variant="field"
        sameWidth
        aria-labelledby={labelId}
      />
    </div>
  );
}
