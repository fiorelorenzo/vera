/**
 * A pause whose run state could not be saved is never asked: answering it would resume from an older
 * step and run tools again (LOR-1608). The chat says so instead, in the person's language
 * (`com_error_agent_state_not_saved`); the English sentence is the fallback the message keeps.
 */
export const AGENT_STATE_NOT_SAVED = 'agent_state_not_saved';

export const AGENT_STATE_NOT_SAVED_TEXT: string = `I needed your approval, but I could not save the state of this run, so I did not ask. Nothing was approved and the waiting step did not run.\n${JSON.stringify(
  { type: AGENT_STATE_NOT_SAVED },
)}`;
