/**
 * Product module (docs/develop/head/tool-files.md, "A scan or a photo a person attaches"): where an upload goes that has no text
 * to extract. A scanned PDF and a photo of a page are read by the model, not by an extractor: Vera runs no OCR service
 * (`ocr:` is absent from its config), and the document parser reads a text layer only, so "Upload as Text" used to
 * refuse both with a message about an OCR service the installation does not have.
 *
 * `routeScanUpload` is the one call `processAgentFileUpload` makes (a few lines in `process.js`): for a message
 * attachment sent to text extraction that has no text to extract, it answers `'provider'`, and the upload is stored
 * as the plain upload is, to be delivered to the model as a document part or as pictures (`encodeAndFormatDocuments`,
 * `encodeAndFormatImages`, and for a scan on a provider that reads a PDF's text layer only, `attachedScanPictures`).
 */
const fs = require('fs');
const { logger } = require('@librechat/data-schemas');
const { EToolResources } = require('librechat-data-provider');
const { hasTextLayer, hasActiveFileFieldPolicy } = require('@librechat/api');

/** The sentence for a file that has no text to keep, in words a person reads: no service, no extractor. */
const noTextSentence = (name) =>
  `"${name}" has no text that can be read from it. Attach it to a message instead, and the model will look at it.`;

/** The largest PDF looked at: the most a provider takes as a document (Anthropic's 32 MB), read whole into memory to open. */
const MAX_SCAN_CHECK_BYTES = 32 * 1024 * 1024;

/** Whether a PDF is a scan; null when it is too large to look at or cannot be opened, which its own reader then reports. */
async function isScan(file) {
  if ((file.size ?? 0) > MAX_SCAN_CHECK_BYTES) {
    return null;
  }
  try {
    return !(await hasTextLayer(await fs.promises.readFile(file.path)));
  } catch (error) {
    logger.debug(
      `[scanUploads] Could not tell whether ${file.originalname} has text: ${error?.message}`,
    );
    return null;
  }
}

/**
 * @param {object} params
 * @param {Express.Multer.File} params.file The upload, on disk.
 * @param {object} [params.appConfig] The request's app config: an `ocr` block means an OCR strategy reads scans, and nothing here applies; an active file content filter keeps the file on the extraction path.
 * @param {boolean} params.messageAttachment Whether the file is attached to a message (and so can be sent on), not kept on an agent.
 * @param {string} [params.toolResource] Where the upload is going once routing has decided.
 * @param {string} params.plainPath Where the plain upload of this type goes on this endpoint (`resolveUploadLLMDeliveryPath` with no tool resource):
 *   `'provider'` only where the endpoint can take a PDF or a picture and the administrator did not route the type to text.
 * @returns {Promise<'provider' | null>} `'provider'` when the file is to be delivered to the model as itself; null leaves it to its own reader.
 * @throws {Error} for a scan that no reader can extract text from, and for a scan or a picture kept on an agent, which holds extracted text only.
 */
async function routeScanUpload({ file, appConfig, messageAttachment, toolResource, plainPath }) {
  if (toolResource !== EToolResources.context || appConfig?.ocr != null) {
    return null;
  }
  const isPicture = file.mimetype.startsWith('image/');
  if (!isPicture && !(file.mimetype === 'application/pdf' && (await isScan(file)) === true)) {
    return null;
  }
  /* The content filter inspects the text a context upload extracts; a file sent on as itself would reach the model uninspected. */
  const inspected = hasActiveFileFieldPolicy(appConfig?.filters, ['content']);
  if (messageAttachment && plainPath === 'provider' && !inspected) {
    return 'provider';
  }
  /* A picture on a message is left to its own reader, which may be a RAG text extraction an administrator configured. */
  if (!messageAttachment || (!isPicture && !process.env.RAG_API_URL)) {
    throw new Error(noTextSentence(file.originalname));
  }
  return null;
}

module.exports = { routeScanUpload, noTextSentence };
