/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 */
import { Button } from '@librechat/client';
import { useNavigate } from 'react-router-dom';
import type { TModelSpec } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** A new chat with the agent `spec` is. */
export default function StartChatButton({
  spec,
  className,
}: {
  spec: TModelSpec;
  className?: string;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  return (
    <Button
      type="button"
      className={cn('min-h-11 shrink-0', className)}
      onClick={() => navigate(`/c/new?spec=${encodeURIComponent(spec.name)}`)}
    >
      {localize('com_agents_start_chat')}
    </Button>
  );
}
