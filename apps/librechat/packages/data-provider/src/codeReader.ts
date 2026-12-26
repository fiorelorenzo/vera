/** TENANT-ONLY. What the parts of the app that meet a call of the code reader share. */

export const CODE_READER_SERVER = 'code-reader';

/** A mounted tool of the code reader, by the name a call carries. */
export const isCodeReaderCall = (name: unknown): boolean =>
  typeof name === 'string' && name.endsWith(`_mcp_${CODE_READER_SERVER}`);

/**
 * What a shared copy of a chat holds in place of a call's arguments and output: code read in a project is not shared. The app words it
 * in the reader's language; a fork of the copy hands it to the model as it is.
 */
export const CODE_NOT_SHARED = 'Code read in a project is not shared.';
