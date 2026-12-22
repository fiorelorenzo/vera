/**
 * A pause whose run state could not be saved is never asked: answering it would resume from an older
 * step and run tools again (LOR-1608). The chat says so instead, in the person's language
 * (`com_error_agent_state_not_saved`); the English sentence is the fallback the message keeps.
 */
export const AGENT_STATE_NOT_SAVED = 'agent_state_not_saved';

export const AGENT_STATE_NOT_SAVED_TEXT: string = `I had to ask you something before going on, but I could not save the state of this run, so I did not ask. The waiting step did not run.\n${JSON.stringify(
  { type: AGENT_STATE_NOT_SAVED },
)}`;

/**
 * A question this build of the head can no longer restore (LOR-1611). The chat says it and offers
 * to run the step again (`com_error_approval_question_lost`).
 */
export const APPROVAL_QUESTION_LOST = 'approval_question_lost';

export const APPROVAL_QUESTION_LOST_TEXT: string = `The question I was waiting on was lost when the service restarted. Nothing was approved and the waiting step did not run.\n${JSON.stringify(
  { type: APPROVAL_QUESTION_LOST },
)}`;
