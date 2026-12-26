/** TENANT-ONLY. A plan's proposal that waits for the person, on Approvals: the plan's header and the tree. */
import { useMemo } from 'react';
import { usePlans } from '~/hooks/usePlans';
import PlanHeader from './PlanHeader';
import PlanTree from './PlanTree';

export default function PlanApproval({ planId }: { planId: string }) {
  const scope = useMemo(() => ({ plan: planId }), [planId]);
  const { plans, act } = usePlans(scope);
  const plan = plans[0];
  if (plan?.proposal == null) {
    return null;
  }
  return (
    <div className="space-y-2">
      <PlanHeader plan={plan} act={act} />
      <PlanTree plan={plan} act={act} />
    </div>
  );
}
