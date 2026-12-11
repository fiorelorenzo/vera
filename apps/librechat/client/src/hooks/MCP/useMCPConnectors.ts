import { useMemo } from 'react';
import { normalizeServerName } from 'librechat-data-provider';
import { useCatalogReady } from '../useCatalogWarmup';
import { useMCPServersQuery } from '~/data-provider';
import { connectorLogo, readableName } from '~/components/TenantSettings/labels';
import type { LogoRef } from '~/components/Logo';

/** A connector as a tool step shows it: the title a person knows it by and the logo the product draws for it. */
export type MCPConnector = {
  /** The configured name, as the logo route and the settings pages know it (tool keys carry its normalized form). */
  name: string;
  title: string;
  logo: LogoRef | null;
};

/** The connector a tool key names; one that is not configured (a catalog not loaded yet, a server a role no longer reaches) is still drawn, as its name in words on the letter mark. */
export function resolveConnector(
  connectors: ReadonlyMap<string, MCPConnector>,
  server: string,
): MCPConnector {
  return connectors.get(server) ?? { name: server, title: readableName(server), logo: null };
}

/**
 * Every configured connector by the normalized name tool keys carry, with its title (its own, else its name as words, never the
 * machine name) and the logo `Logo` draws: the same resolution as the Connections page and the Settings connector rows
 * (`connectorLogo`), so a connector shows with its product's mark wherever it appears. These observers mount from rendered
 * messages, so they must not pull the server catalog onto the first-render path ahead of the warmup schedule.
 */
export function useMCPConnectors(): Map<string, MCPConnector> {
  const mcpServersReady = useCatalogReady('mcpServers');
  const { data: servers } = useMCPServersQuery({ enabled: mcpServersReady });

  return useMemo(() => {
    const map = new Map<string, MCPConnector>();
    for (const [name, config] of Object.entries(servers ?? {})) {
      const title = typeof config.title === 'string' ? config.title.trim() : '';
      map.set(normalizeServerName(name), {
        name,
        title: title.length > 0 ? title : readableName(name),
        logo: connectorLogo({ ...config, name }),
      });
    }
    return map;
  }, [servers]);
}

/**
 * Configured MCP server names in the normalized form tool keys are built from,
 * so they can be matched against a key. The config is keyed by the raw name.
 */
export function useMCPServerNames(): string[] {
  const mcpServersReady = useCatalogReady('mcpServers');
  const { data: servers } = useMCPServersQuery({ enabled: mcpServersReady });
  return useMemo(() => (servers ? Object.keys(servers).map(normalizeServerName) : []), [servers]);
}

/**
 * The display title each configured server gives itself, keyed by the normalized name tool keys carry. A server
 * without a title is not in the map: the caller shows the server's name.
 */
export function useMCPServerTitles(): Map<string, string> {
  const mcpServersReady = useCatalogReady('mcpServers');
  const { data: servers } = useMCPServersQuery({ enabled: mcpServersReady });

  return useMemo(() => {
    const map = new Map<string, string>();
    for (const [serverName, config] of Object.entries(servers ?? {})) {
      const title = typeof config.title === 'string' ? config.title.trim() : '';
      if (title.length > 0) {
        map.set(normalizeServerName(serverName), title);
      }
    }
    return map;
  }, [servers]);
}
