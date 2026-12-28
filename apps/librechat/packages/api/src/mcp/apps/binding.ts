import { digestTenant } from '@librechat/data-schemas';
import { createHmac, timingSafeEqual } from 'crypto';
import type { MCPConnectionTarget, MCPOptions } from '../types';
import { getMCPAppToolsPublicationGeneration } from '../toolsChanged';

const BINDING_VERSION = 'v1';
/** TENANT-ONLY: a view made by an agent of a person's own, which the binding names and its signature covers. */
const AGENT_BINDING_VERSION = 'v1a';
const BINDING_KEY_DOMAIN = 'librechat:mcp-app:server-binding:v1';

export type MCPAppRuntimeTarget =
  | { type: 'stdio'; command: string; args: string[]; cwd: string | null; env: [string, string][] }
  | { type: string; url: string };

export interface MCPAppBindingSubject {
  userId: string;
  tenantId?: string | null;
  serverName: string;
  connectionTarget: MCPConnectionTarget;
  runtimeTarget: MCPAppRuntimeTarget;
  /** TENANT-ONLY: the agent of a person's own whose answer made the view; absent for any other. */
  agentId?: string;
}

/**
 * TENANT-ONLY: the agent `binding` was signed for, as it names it. Believe it only once `verify` held: what it names is
 * what the head signed when the view was made, never the browser's word.
 */
export function mcpAppBindingAgent(binding: unknown): string | undefined {
  if (typeof binding !== 'string') {
    return undefined;
  }
  const [version, agentId, signature] = binding.split('.');
  return version === AGENT_BINDING_VERSION && signature ? agentId : undefined;
}

export interface MCPAppBindingCodec {
  create(subject: MCPAppBindingSubject): string;
  verify(binding: string, subject: MCPAppBindingSubject): boolean;
}

/** Keeps routing identity while excluding live request headers and refreshable credentials. */
export function projectMCPAppRuntimeTarget(config: MCPOptions): MCPAppRuntimeTarget {
  if (config.type === 'stdio') {
    return {
      type: 'stdio',
      command: config.command,
      args: [...config.args],
      cwd: config.cwd ?? null,
      env: Object.entries(config.env ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    };
  }
  return { type: config.type, url: config.url };
}

export function createMCPAppBindingCodec(secret: string): MCPAppBindingCodec {
  if (!secret) {
    throw new Error('JWT_SECRET is required to bind persisted MCP Apps');
  }
  const key = createHmac('sha256', secret).update(BINDING_KEY_DOMAIN).digest();
  const digest = (subject: MCPAppBindingSubject): string => {
    const payload = JSON.stringify({
      userId: subject.userId,
      tenantId: subject.tenantId ?? null,
      serverName: subject.serverName,
      connectionOwner: subject.connectionTarget.connectionOwner,
      configGeneration: getMCPAppToolsPublicationGeneration(subject.connectionTarget.serverConfig),
      runtimeTarget: subject.runtimeTarget,
      ...(subject.agentId && { agentId: subject.agentId }),
    });
    return createHmac('sha256', key).update(payload).digest('base64url');
  };
  const create = (subject: MCPAppBindingSubject): string =>
    subject.agentId
      ? `${AGENT_BINDING_VERSION}.${subject.agentId}.${digest(subject)}`
      : `${BINDING_VERSION}.${digest(subject)}`;

  return {
    create,
    verify(binding, subject) {
      const agentId = mcpAppBindingAgent(binding);
      if (agentId == null && !binding.startsWith(`${BINDING_VERSION}.`)) {
        return false;
      }
      const actual = Buffer.from(binding);
      /* TENANT-ONLY: what it names is part of what is signed. */
      const signed = { ...subject, agentId };
      /* TENANT-ONLY: a view made before the installation's records had its tenant holds none. */
      const forms = [signed, { ...signed, tenantId: digestTenant(signed.tenantId) }];
      return forms.some((form) => {
        const expected = Buffer.from(create(form));
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      });
    },
  };
}
