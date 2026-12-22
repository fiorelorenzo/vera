import { useId } from 'react';
import { Input, Label } from '@librechat/client';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

/** The tags a typed list names: commas or spaces apart. */
export const tagsOf = (text: string): string[] => text.split(/[,\s]+/).filter(Boolean);

/** TENANT-ONLY: the older memory tags that belong to a project. Offered only where projects keep pages. */
export default function ProjectMemoryField({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const { data: startupConfig } = useGetStartupConfig();
  if (startupConfig?.projectPagesEnabled !== true) {
    return null;
  }
  return (
    <div className="space-y-2">
      <Label htmlFor={id} className="text-sm font-medium">
        {localize('com_ui_project_memory_tags')}
      </Label>
      <Input
        id={id}
        value={value}
        disabled={disabled}
        placeholder={localize('com_ui_project_memory_tags_help')}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}
