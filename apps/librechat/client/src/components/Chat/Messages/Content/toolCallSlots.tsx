import { setToolCallAttachments } from './toolCallAttachment';
import { MCPAppViews } from '~/components/MCPUIResource';
import ResultSurfaces from '~/components/Chat/Surface/ResultSurfaces';
import { AttachmentGroup } from './Parts';

setToolCallAttachments((attachments) => (
  <>
    <AttachmentGroup attachments={attachments} />
    <ResultSurfaces attachments={attachments} />
    <MCPAppViews attachments={attachments} />
  </>
));
