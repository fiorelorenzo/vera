/**
 * TENANT-ONLY. The system line of a turn the head started because a plan was answered, drawn with the header a subagent
 * wake-up uses, never as a message in the person's name.
 */
import { ListChecks } from 'lucide-react';
import {
  SystemEventHeader,
  SystemEventIcon,
  systemEventHeaderClasses,
} from '@librechat/chat/components';
import type { PlanResumed as Resumed } from './Parts/planResumed';
import { useLocalize } from '~/hooks';

export default function PlanResumed({ resumed }: { resumed: Resumed }) {
  const localize = useLocalize();
  return (
    <div className={systemEventHeaderClasses} data-testid="plan-resumed">
      <SystemEventHeader
        icon={
          <SystemEventIcon>
            <ListChecks className="size-4" />
          </SystemEventIcon>
        }
        label={localize(resumed.change ? 'com_ui_plan_resumed_change' : 'com_ui_plan_resumed', {
          0: resumed.title,
        })}
      />
    </div>
  );
}
