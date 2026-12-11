import { StatusBadge } from '@librechat/client';
import { Zap } from 'lucide-react';
import type { MCPServerStatus } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { LOOK } from '~/components/Status/vocabulary';

interface MCPStatusBadgeProps {
  serverStatus?: MCPServerStatus;
  isInitializing?: boolean;
  className?: string;
}

/**
 * Status badge for MCP servers, used in dialogs where text status is needed: the shared `StatusBadge`, so colour, icon and words
 * always come together. Connected is the done look, needs sign-in the attention look, an error the failed look; connecting is the V mark.
 */
export default function MCPStatusBadge({
  serverStatus,
  isInitializing = false,
  className,
}: MCPStatusBadgeProps) {
  const localize = useLocalize();

  if (isInitializing) {
    return (
      <StatusBadge
        role="status"
        aria-live="polite"
        busy
        tone="info"
        icon={Zap}
        className={className}
        label={localize('com_nav_mcp_status_initializing')}
      />
    );
  }

  if (!serverStatus) {
    return null;
  }

  const { connectionState, requiresOAuth } = serverStatus;

  if (connectionState === 'connecting') {
    return (
      <StatusBadge
        role="status"
        aria-live="polite"
        busy
        tone="info"
        icon={Zap}
        className={className}
        label={localize('com_nav_mcp_status_connecting')}
      />
    );
  }

  if (serverStatus.requestScoped) {
    return (
      <StatusBadge
        role="status"
        tone="info"
        icon={Zap}
        className={className}
        label={localize('com_nav_mcp_status_on_demand')}
      />
    );
  }

  if (connectionState === 'disconnected') {
    return requiresOAuth ? (
      <StatusBadge
        role="status"
        {...LOOK.attention}
        className={className}
        label={localize('com_nav_mcp_status_needs_auth')}
      />
    ) : (
      <StatusBadge
        role="status"
        {...LOOK.stopped}
        className={className}
        label={localize('com_nav_mcp_status_disconnected')}
      />
    );
  }

  if (connectionState === 'error') {
    return (
      <StatusBadge
        role="status"
        {...LOOK.failed}
        className={className}
        label={localize('com_nav_mcp_status_error')}
      />
    );
  }

  if (connectionState === 'connected') {
    return (
      <StatusBadge
        role="status"
        {...LOOK.done}
        className={className}
        label={localize('com_nav_mcp_status_connected')}
      />
    );
  }

  return null;
}

/**
 * Returns the status dot color class - unified across all MCP components.
 *
 * Colors:
 * - Green: Connected
 * - Blue: Connecting/Initializing or request-scoped on-demand
 * - Amber: Needs action (OAuth required while disconnected)
 * - Gray: Disconnected (neutral)
 * - Red: Error
 */
export function getStatusDotColor(
  serverStatus?: MCPServerStatus,
  isInitializing?: boolean,
): string {
  if (isInitializing) {
    return 'bg-status-info';
  }

  if (!serverStatus) {
    return 'bg-status-neutral';
  }

  const { connectionState, requiresOAuth } = serverStatus;

  if (connectionState === 'connecting') {
    return 'bg-status-info';
  }

  if (serverStatus.requestScoped) {
    return 'bg-status-info';
  }

  if (connectionState === 'connected') {
    return 'bg-status-success';
  }

  if (connectionState === 'error') {
    return 'bg-status-error';
  }

  if (connectionState === 'disconnected') {
    if (requiresOAuth) {
      return 'bg-status-warning';
    }
    return 'bg-status-neutral';
  }

  return 'bg-status-neutral';
}
