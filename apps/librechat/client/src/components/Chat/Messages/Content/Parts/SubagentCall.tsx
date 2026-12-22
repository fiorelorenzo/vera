import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { EModelEndpoint } from 'librechat-data-provider';
import { AttachmentGroup, SubagentCall as PackageSubagentCall } from '@librechat/chat/components';
import type { SubagentCallProps, SubagentCallContext } from '@librechat/chat/components';
import type { Agent, TMessage } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { useMessageContext } from '~/Providers/MessageContext';
import { useShareContext } from '~/Providers/ShareContext';
import MessageIcon from '~/components/Share/MessageIcon';
import { MCPAppViews } from '~/components/MCPUIResource';
import ResultSurfaces from '~/components/Chat/Surface/ResultSurfaces';
import { useMCPServerNames } from '~/hooks/MCP';
import { useLocalize } from '~/hooks';
import { toolStepSentence } from '~/utils/toolSteps';

const agentMessage = { endpoint: EModelEndpoint.agents, isCreatedByUser: false } as TMessage;
const renderAgentIcon = (agent: Agent | undefined) => (
  <MessageIcon message={agentMessage} agent={agent} />
);
const renderAttachments: SubagentCallContext['renderAttachments'] = (attachments) => (
  <>
    <AttachmentGroup attachments={attachments} />
    <ResultSurfaces attachments={attachments} />
    <MCPAppViews attachments={attachments} />
  </>
);

/** App subscriptions stay here; the package owns the card and its panel behavior. */
export default function SubagentCall(props: SubagentCallProps) {
  const message = useMessageContext();
  const share = useShareContext();
  const agentsMap = useAgentsMapContext();
  const mcpServerNames = useMCPServerNames();
  const translate = useLocalize();
  const language = useTranslation().i18n.language;
  const localize = useCallback<SubagentCallContext['localize']>(
    (key, values) => translate(key as TranslationKeys, values),
    [translate],
  );
  const sentence = useCallback<NonNullable<SubagentCallContext['toolStepSentence']>>(
    (tool, server) =>
      toolStepSentence(tool, (key) => translate(key as TranslationKeys), language, server),
    [translate, language],
  );
  return (
    <PackageSubagentCall
      {...props}
      {...share}
      message={message}
      agentsMap={agentsMap}
      mcpServerNames={mcpServerNames}
      localize={localize}
      renderAgentIcon={renderAgentIcon}
      renderAttachments={renderAttachments}
      toolStepSentence={sentence}
    />
  );
}
