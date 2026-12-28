import { ErrorTypes, ViolationTypes } from 'librechat-data-provider';
import type { ComponentType } from 'react';
import type { ErrorRendererProps } from './parts';
import type { TranslationKeys } from '~/hooks';
import { ProviderErrorCodes } from './parts';
import ProviderError from './ProviderError';
import QuestionLost from './QuestionLost';
import UserKeyError from './UserKeyError';
import BalanceError from './BalanceError';
import ContextError from './ContextError';
import ModelError from './ModelError';
import LimitError from './LimitError';
import AgentError from './AgentError';

/**
 * The `type` of the payload a turn refused for want of a subscription account stores
 * (`SUBSCRIPTION_ACCOUNT_CODE`, packages/api/src/utils/subscriptionPrefix.ts): a code of the tenant head, not of LibreChat.
 */
const SUBSCRIPTION_ACCOUNT_MISSING = 'subscription_account_missing';
/** The same file's `SUBSCRIPTION_NO_MODEL_CODE`: nothing of the person's can answer the voice. */
const SUBSCRIPTION_NO_MODEL = 'subscription_no_model';
/** The same file's `SUBSCRIPTION_UNAVAILABLE_CODE`: what could answer it does not work now. */
const SUBSCRIPTION_ACCOUNT_UNAVAILABLE = 'subscription_account_unavailable';
/** The same file's `SUBSCRIPTION_AWAY_CODE`: the services that serve the subscriptions did not come back in time. */
const SUBSCRIPTION_SERVICE_AWAY = 'subscription_service_away';
/** A turn refused over the person's own API key (`OWN_KEY_REFUSALS`, packages/api/src/utils/ownKey.ts): codes of the tenant head. */
const OWN_KEY_OFF = 'own_key_off';
const OWN_KEY_REFUSED = 'own_key_refused';
const OWN_KEY_NO_CREDIT = 'own_key_no_credit';
const OWN_KEY_AWAY = 'own_key_service_away';
const OWN_KEY_NEEDED = 'own_key_needed';
/** A new turn on an agent of the person's own that is gone (`ownAgentDoors.js`): a code of the tenant head. */
const OWN_AGENT_GONE = 'own_agent_gone';
/** The trial of an agent being made: one is already answering, or it was closed (`ownAgentTrial.js`). */
const OWN_AGENT_TRIAL_BUSY = 'own_agent_trial_busy';
const OWN_AGENT_TRIAL_OVER = 'own_agent_trial_over';

/**
 * The `type` of the payload a scheduled run stores when it stopped because it could not wait for an approval
 * (`SCHEDULED_RUN_CANNOT_PAUSE`, packages/api/src/schedules/pause.ts): the operator's English sentence stays in the logs.
 */
const SCHEDULED_RUN_CANNOT_PAUSE = 'scheduled_run_cannot_pause';

/**
 * The `type` of the payload a turn stores when it did not ask for an approval because the run's state could not be saved
 * (`AGENT_STATE_NOT_SAVED`, packages/api/src/agents/hitl/unsaved.ts).
 */
const AGENT_STATE_NOT_SAVED = 'agent_state_not_saved';

/**
 * Codes whose whole rendering is one localized sentence.
 *
 * Anything needing a provider name, a number, a permission check or an action belongs in
 * `errorRenderers` instead.
 */
export const errorCopy: Record<string, TranslationKeys> = {
  [ErrorTypes.MODERATION]: 'com_error_moderation',
  [ErrorTypes.INVALID_ACTION]: 'com_error_invalid_action_error',
  [ErrorTypes.MODELS_NOT_LOADED]: 'com_error_models_not_loaded',
  [ErrorTypes.GOOGLE_TOOL_CONFLICT]: 'com_error_google_tool_conflict',
  [ErrorTypes.GOOGLE_VIDEO_UNPROCESSABLE]: 'com_error_google_video_unprocessable',
  [ErrorTypes.RESOURCE_RECOVERY_REQUIRED]: 'com_error_resource_recovery_required',
  [ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED]:
    'com_error_stateful_code_environment_not_allowed',
  [ErrorTypes.STREAM_EXPIRED]: 'com_error_stream_expired',
  [ErrorTypes.MODEL_NOT_FOUND]: 'com_error_model_not_found',
  [SUBSCRIPTION_ACCOUNT_MISSING]: 'com_error_subscription_account_missing',
  [SUBSCRIPTION_NO_MODEL]: 'com_error_subscription_no_model',
  [SUBSCRIPTION_ACCOUNT_UNAVAILABLE]: 'com_error_subscription_account_unavailable',
  [SUBSCRIPTION_SERVICE_AWAY]: 'com_error_subscription_service_away',
  [OWN_KEY_OFF]: 'com_error_own_key_off',
  [OWN_KEY_REFUSED]: 'com_error_own_key_refused',
  [OWN_KEY_NO_CREDIT]: 'com_error_own_key_no_credit',
  [OWN_KEY_AWAY]: 'com_error_own_key_service_away',
  [OWN_KEY_NEEDED]: 'com_error_own_key_needed',
  [OWN_AGENT_GONE]: 'com_error_own_agent_gone',
  [OWN_AGENT_TRIAL_BUSY]: 'com_error_own_agent_trial_busy',
  [OWN_AGENT_TRIAL_OVER]: 'com_error_own_agent_trial_over',
  [SCHEDULED_RUN_CANNOT_PAUSE]: 'com_error_scheduled_run_cannot_pause',
  [AGENT_STATE_NOT_SAVED]: 'com_error_agent_state_not_saved',
  [ErrorTypes.MODEL_RATE_LIMIT]: 'com_error_model_rate_limit',
  [ErrorTypes.MODEL_STREAM_CLOSED]: 'com_error_model_stream_closed',
  [ErrorTypes.MODEL_STREAM_STALLED]: 'com_error_model_stream_stalled',
  [ErrorTypes.COMPACTION_FAILED]: 'com_error_compaction_failed',
  [ErrorTypes.AUTH_FAILED]: 'com_error_auth_failed',
  [ErrorTypes.AUTH_RATE_LIMITED]: 'com_error_auth_rate_limited',
  [ErrorTypes.AUTH_BANNED]: 'com_error_auth_banned',
  [ErrorTypes.AUTH_CROSS_ORIGIN]: 'com_auth_error_login_cross_origin',
  [ViolationTypes.BAN]: 'com_error_ban',
  [ViolationTypes.CONVO_ACCESS]: 'com_error_convo_access',
  [ViolationTypes.TOOL_CALL_LIMIT]: 'com_error_tool_call_limit',
  [ViolationTypes.SHARE_LIMIT]: 'com_error_share_limit',
  [ViolationTypes.LOGINS]: 'com_error_logins',
  [ViolationTypes.REGISTRATIONS]: 'com_error_registrations',
  [ViolationTypes.RESET_PASSWORD_LIMIT]: 'com_error_reset_password_limit',
  [ViolationTypes.VERIFY_EMAIL_LIMIT]: 'com_error_verify_email_limit',
  [ViolationTypes.NON_BROWSER]: 'com_error_non_browser',
  [ViolationTypes.GENERAL]: 'com_error_request_blocked',
};

/** Codes whose copy depends on payload fields, deployment capabilities or the user's rights. */
export const errorRenderers: Record<string, ComponentType<ErrorRendererProps>> = {
  /** A code of the tenant head (`APPROVAL_QUESTION_LOST`). */
  approval_question_lost: QuestionLost,
  [ErrorTypes.NO_USER_KEY]: UserKeyError,
  [ErrorTypes.EXPIRED_USER_KEY]: UserKeyError,
  [ErrorTypes.INVALID_USER_KEY]: UserKeyError,
  [ErrorTypes.NO_BASE_URL]: UserKeyError,
  [ErrorTypes.INVALID_BASE_URL]: UserKeyError,
  [ProviderErrorCodes.INVALID_API_KEY]: UserKeyError,
  [ProviderErrorCodes.INSUFFICIENT_QUOTA]: UserKeyError,
  [ErrorTypes.INVALID_AGENT_PROVIDER]: AgentError,
  [ErrorTypes.MISSING_MODEL]: ModelError,
  [ErrorTypes.ENDPOINT_MODELS_NOT_LOADED]: ModelError,
  [ErrorTypes.UPSTREAM_MODEL_ERROR]: ModelError,
  [ErrorTypes.CODE_WORKSPACE_UNAVAILABLE]: ModelError,
  [ViolationTypes.ILLEGAL_MODEL_REQUEST]: ModelError,
  [ErrorTypes.REFUSAL]: ProviderError,
  [ErrorTypes.GOOGLE_ERROR]: ProviderError,
  [ErrorTypes.INVALID_REQUEST]: ProviderError,
  [ErrorTypes.NO_SYSTEM_MESSAGES]: ProviderError,
  [ErrorTypes.MODEL_NOT_FOUND]: ProviderError,
  [ErrorTypes.MODEL_RATE_LIMIT]: ProviderError,
  [ErrorTypes.INPUT_LENGTH]: ContextError,
  [ErrorTypes.EMPTY_MESSAGES]: ContextError,
  [ErrorTypes.FINAL_CONTEXT_OVERFLOW]: ContextError,
  [ErrorTypes.COMPACTION_SKIPPED]: ContextError,
  [ViolationTypes.TOKEN_BALANCE]: BalanceError,
  [ViolationTypes.MESSAGE_LIMIT]: LimitError,
  [ViolationTypes.CONCURRENT]: LimitError,
  [ViolationTypes.FILE_UPLOAD_LIMIT]: LimitError,
  [ViolationTypes.TTS_LIMIT]: LimitError,
  [ViolationTypes.STT_LIMIT]: LimitError,
};
