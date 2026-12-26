import type { MCPManager } from './MCPManager';
import type { RequestBody } from '~/types';
import { withMCPAgentContext } from './request';

type ToolInvocation = Parameters<MCPManager['callTool']>[0];
export type AgentMCPToolInvoker = (
  manager: Pick<MCPManager, 'callTool'>,
  invocation: ToolInvocation,
) => ReturnType<MCPManager['callTool']>;

/** Own the tool identity across construction, runtime overrides, and invocation retries. */
export function createAgentMCPTool<
  T extends {
    agentId?: string;
    projectId?: string;
    projectTag?: string;
    temporary?: boolean;
    requestBody?: RequestBody;
  },
  R,
>(input: T, construct: (bound: T & { invokeTool: AgentMCPToolInvoker }) => R): R {
  const { agentId, projectId, projectTag, temporary } = input;
  return construct({
    ...input,
    requestBody: withMCPAgentContext(input.requestBody, agentId, projectId, projectTag, temporary),
    invokeTool: (manager, invocation) =>
      manager.callTool({
        ...invocation,
        requestBody: withMCPAgentContext(
          invocation.requestBody,
          agentId,
          projectId,
          projectTag,
          temporary,
        ),
      }),
  });
}
