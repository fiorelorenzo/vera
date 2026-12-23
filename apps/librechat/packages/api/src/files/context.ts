import { logger } from '@librechat/data-schemas';
import { mergeFileConfig } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { TokenCountFn } from '~/utils/text';
import type { ServerRequest } from '~/types';
import { admitFileTexts, cutFileNote, fileTextPreview, isTextDelivered } from './textBudget';
import type { BudgetFile } from './textBudget';
import { processTextWithTokenLimit } from '~/utils/text';

/**
 * Stand-in text for a user turn that carries attachments but no typed message.
 * Anthropic and the Assistants API both reject empty user content, and files
 * that reach the model out-of-band (RAG, code environment) leave nothing else
 * in the turn, so the payload needs this minimal note. The stored message keeps
 * its empty text so the UI still renders the attachment on its own.
 */
export const ATTACHMENT_ONLY_TEXT = 'Please refer to the attached file(s).';

/**
 * Title-generation input for a turn the user sent without typing anything.
 * Immediate title timing runs before any response exists, so the attachment
 * filenames are the only conversation-specific signal available; without them
 * the title model is prompted with an empty string and invents a topic.
 */
export function getAttachmentTitleText(files?: TFile[] | null): string {
  if (!files?.length) {
    return '';
  }

  const filenames = files.map((file) => file.filename).filter(Boolean);
  return filenames.length > 0 ? `Attached file(s): ${filenames.join(', ')}` : '';
}

/**
 * Extracts text context from attachments and returns formatted text.
 * This handles text that was already extracted from files (OCR, transcriptions, document text, etc.)
 * @param params - The parameters object
 * @param params.attachments - Array of file attachments
 * @param params.req - Express request object for config access
 * @param params.tokenCountFn - Function to count tokens in text
 * @param params.hasWorkspace - Whether the reader can open a file in its workspace folder
 * @returns The formatted file context text, or undefined if no text found
 */
export async function extractFileContext({
  attachments,
  req,
  tokenCountFn,
  hasWorkspace = false,
}: {
  attachments: readonly (Pick<TFile, 'text' | 'filename'> &
    Partial<Pick<TFile, 'file_id' | 'type' | 'bytes'>> & {
      metadata?: BudgetFile['metadata'];
      source?: string;
      llmDeliveryPath?: string;
    })[];
  req?: ServerRequest;
  tokenCountFn: TokenCountFn;
  hasWorkspace?: boolean;
}): Promise<string | undefined> {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }

  const fileConfig = mergeFileConfig(req?.config?.fileConfig);
  const fileTokenLimit = req?.body?.fileTokenLimit ?? fileConfig.fileTokenLimit;

  if (!fileTokenLimit) {
    // If no token limit, return undefined (no processing)
    return undefined;
  }

  let resultText = '';
  const admissions = admitFileTexts(req, attachments);

  for (const [index, file] of attachments.entries()) {
    if (!isTextDelivered(file) || !file.text) {
      continue;
    }

    let shownText: string;
    const { whole, previewChars } = admissions[index];
    if (whole) {
      const { text: limitedText, wasTruncated } = await processTextWithTokenLimit({
        text: file.text,
        tokenLimit: fileTokenLimit,
        tokenCountFn,
      });

      if (wasTruncated) {
        logger.debug(
          `[extractFileContext] Text content truncated for file: ${file.filename} due to token limits`,
        );
      }
      shownText = wasTruncated
        ? `${limitedText}\n${cutFileNote(req, file, hasWorkspace)}`
        : limitedText;
    } else {
      shownText = fileTextPreview(file, hasWorkspace, previewChars);
    }

    resultText += `${!resultText ? 'Attached document(s):\n```md' : '\n\n---\n\n'}# "${file.filename}"\n${shownText}\n`;
  }

  if (resultText) {
    resultText += '\n```';
    return resultText;
  }

  return undefined;
}
