/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The faces that follow the activity store. They are their own module, loaded on demand by `RootAvatar` and
 * `EmptyText`: the activity store reaches the run-panel hooks and the auth context, and a surface as basic as an avatar must not
 * pull those into its import chain (it made `AuthContext` evaluate before it had exported).
 */
import { useEffect, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { ActiveJobsResponse } from '~/data-provider';
import { LOADING_LATE_MS } from '~/components/Loading';
import { cn } from '~/utils';
import { useWorkingRowSlot } from '~/components/Chat/Messages/ui/WorkingRowSlot';
import { Face } from './Face';
import { atWork } from './faceModel';
import { useFaceLine } from './useFace';
import { useFaceExpression } from './useFaceExpression';
import type { FacePalette } from './Face';
import store from '~/store';

/**
 * A disc that wears the conversation's expression. On a working answer (a `WorkingRow` has registered its slot in the message's row)
 * it wears the same at-work expression the row's words say: the activity store is written a render late, so the raw value could still
 * read done or idle while the row says what the assistant is doing. Anywhere else (sidebar, picker) it is the raw expression.
 */
export function LiveFace(props: LiveFaceProps) {
  const open = useRecoilValue(store.conversationIdByIndex(0));
  /* The activity store records the open chat only, so a running chat that is not open takes its
     expression from the list of running chats. */
  if (props.working && props.conversationId != null && props.conversationId !== open) {
    return <ListedFace {...props} conversationId={props.conversationId} />;
  }
  return <ActivityFace {...props} />;
}

interface LiveFaceProps {
  palette: FacePalette;
  conversationId?: string | null;
  /** The surface knows the conversation is running (a sidebar row): the face wears the at-work expression even if the store lags. */
  working?: boolean;
  className?: string;
}

/** Waiting for the person, or working. It only reads the list: the sidebar's own query polls it. */
function ListedFace({ palette, conversationId, className }: LiveFaceProps) {
  const { data: waiting } = useQuery<ActiveJobsResponse, unknown, boolean>(
    [QueryKeys.activeJobs],
    () => dataService.getActiveJobs(),
    {
      enabled: false,
      select: (data) => data.waitingJobIds?.includes(conversationId ?? '') === true,
    },
  );
  return (
    <Face
      palette={palette}
      shape="disc"
      expression={waiting === true ? 'waiting' : 'working'}
      className={className}
    />
  );
}

function ActivityFace({ palette, conversationId, working = false, className }: LiveFaceProps) {
  const raw = useFaceExpression(conversationId);
  const { slot } = useWorkingRowSlot();
  const expression = slot != null || working ? atWork(raw) : raw;
  return <Face palette={palette} shape="disc" expression={expression} className={className} />;
}

/**
 * The working answer that has nothing to show yet, for the root voice: one line on the answer's text column. The header's own face
 * wears the expression, so the row draws none; it says in words what the assistant is doing once the wait has lasted `LOADING_LATE_MS`
 * (the rule of every large wait), and the answer's elapsed time stands beside the words (`ElapsedTimer` draws it into `slot`, so the
 * time appears once). The words are the only live region: the time never announces its tick.
 */
export function WorkingRow() {
  const expression = atWork(useFaceExpression());
  const line = useFaceLine(expression);
  const { setSlot } = useWorkingRowSlot();
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), LOADING_LATE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div
      data-testid="working-row"
      data-late={late ? 'true' : 'false'}
      className={cn(
        'text-text-secondary motion-safe:duration-motion-fast flex min-h-5 items-baseline gap-1.5 text-sm motion-safe:transition-opacity motion-safe:ease-in-out',
        late ? 'opacity-100' : 'opacity-0',
      )}
    >
      <p role="status" aria-busy="true" data-testid="working-row-line" className="m-0">
        {line}
      </p>
      <span
        ref={setSlot}
        data-testid="working-row-time"
        className="inline-flex items-baseline gap-1.5 before:content-['·'] empty:hidden"
      />
    </div>
  );
}
