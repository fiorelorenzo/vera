/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The step under way on a driven browser profile, in plain words with the voice's name as subject: a still dot and one
 * sentence per kind of step, under the panel's picture and on the phone strip. Nothing of the page, an address or a typed
 * value can be in it: a sentence is chosen by the kind of step alone (`activityModel`). A screen reader is told once a turn
 * that the voice started working (`StepAnnouncer`), never each step.
 */
import { useContext, useEffect, useState } from 'react';
import { Constants } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { BrowserVerb } from '~/components/Chat/Messages/Content/ToolResultCards/browserSessions';
import { useVoiceName } from '~/components/Face/useFace';
import { ChatContext } from '~/Providers/ChatContext';
import { useActivity } from '~/hooks/Activity';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { BrowserLiveContext } from './BrowserLiveContext';

const DOING_KEY: Record<BrowserVerb, TranslationKeys> = {
  navigate: 'com_ui_browser_doing_navigate',
  back: 'com_ui_browser_doing_back',
  forward: 'com_ui_browser_doing_forward',
  reload: 'com_ui_browser_doing_reload',
  new_tab: 'com_ui_browser_doing_new_tab',
  select_tab: 'com_ui_browser_doing_select_tab',
  close_tab: 'com_ui_browser_doing_close_tab',
  list_tabs: 'com_ui_browser_doing_list_tabs',
  click: 'com_ui_browser_doing_click',
  drag: 'com_ui_browser_doing_drag',
  hover: 'com_ui_browser_doing_hover',
  fill: 'com_ui_browser_doing_fill',
  fill_form: 'com_ui_browser_doing_fill_form',
  type_text: 'com_ui_browser_doing_type_text',
  press_key: 'com_ui_browser_doing_press_key',
  upload_file: 'com_ui_browser_doing_upload_file',
  handle_dialog: 'com_ui_browser_doing_handle_dialog',
  wait: 'com_ui_browser_doing_wait',
  snapshot: 'com_ui_browser_doing_snapshot',
  screenshot: 'com_ui_browser_doing_screenshot',
  script: 'com_ui_browser_doing_script',
  console: 'com_ui_browser_doing_console',
  network: 'com_ui_browser_doing_network',
  resize: 'com_ui_browser_doing_resize',
  emulate: 'com_ui_browser_doing_emulate',
  performance: 'com_ui_browser_doing_performance',
  request_secret: 'com_ui_browser_doing_request_secret',
  fill_secret: 'com_ui_browser_doing_fill_secret',
  other: 'com_ui_browser_doing_misc',
};

/** This conversation's voice, by the name the head shows it with. */
function useSpeaker(): string {
  const conversation = useContext(ChatContext)?.conversation;
  return useVoiceName({ voiceId: conversation?.spec, agentId: conversation?.agent_id });
}

/** The sentence of a step; `null`, a profile nothing of this chat is on, only says it is in use. */
function useStepSentence(): (step: BrowserVerb | null) => string {
  const localize = useLocalize();
  const name = useSpeaker();
  return (step) =>
    step == null ? localize('com_ui_browser_in_use') : localize(DOING_KEY[step], { 0: name });
}

function Announcement() {
  const localize = useLocalize();
  const name = useSpeaker();
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const { turn, submitting, working } = useActivity(conversationId);
  const started = submitting && Object.values(working).some((step) => step !== null);
  const key = `${conversationId} ${turn}`;
  /** The turn whose start was said: the words stay as they are until it ends, so nothing says them twice. */
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    if (started) {
      setSaid(key);
    }
  }, [started, key]);
  return (
    <span aria-live="polite" className="sr-only" data-testid="browser-step-announcer">
      {submitting && said === key ? localize('com_ui_browser_doing_here', { 0: name }) : ''}
    </span>
  );
}

/**
 * The live region for the start of the voice's browser work. It is mounted with the chat, empty, so that it is there before
 * its words: the panel and the strip appear together with the first step, too late to be heard.
 */
export function StepAnnouncer() {
  return useContext(BrowserLiveContext) == null ? null : <Announcement />;
}

export function StillDot({ tone }: { tone: 'driving' | 'waiting' }) {
  return (
    <span
      aria-hidden="true"
      data-testid="browser-still-dot"
      className={cn(
        'size-2 shrink-0 rounded-full',
        tone === 'waiting' ? 'bg-status-warning' : 'bg-status-info',
      )}
    />
  );
}

/**
 * The second line of the phone strip: the wait for the person, else the step under way. It keeps its height when there is
 * nothing to say, so the strip does not jump.
 */
export function StripStepLine({
  id,
  waiting,
  step,
}: {
  id: string;
  waiting: boolean;
  step: BrowserVerb | null | undefined;
}) {
  const localize = useLocalize();
  const sentence = useStepSentence();
  let words = '\u00a0';
  if (waiting) {
    words = localize('com_ui_browser_live_state_waiting');
  } else if (step !== undefined) {
    words = sentence(step);
  }
  return (
    <span id={id} className="text-text-secondary text-2xs flex items-center gap-1.5">
      {(waiting || step !== undefined) && <StillDot tone={waiting ? 'waiting' : 'driving'} />}
      <span className="truncate">{words}</span>
    </span>
  );
}

/**
 * The line under the picture. `step` is `undefined` where no step is under way: the line keeps its height, so nothing
 * around it moves.
 */
export default function StepLine({ step }: { step: BrowserVerb | null | undefined }) {
  const sentence = useStepSentence();
  return (
    <p
      data-testid="browser-live-step"
      className="text-text-secondary m-0 flex min-h-8 items-center gap-2 px-3 pt-2 text-xs"
    >
      {step !== undefined && (
        <>
          <StillDot tone="driving" />
          <span className="min-w-0 truncate">{sentence(step)}</span>
        </>
      )}
    </p>
  );
}
