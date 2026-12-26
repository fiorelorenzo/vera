/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Quick prompts").
 *
 * The quick prompts under the greeting of an empty conversation:
 * a grid of cards, two columns from the `sm` width and one below it, each a next step with its kind and where it comes from (the
 * conversation it follows, the run or schedule that waits). The set is the signed-in person's, read from the head
 * (`GET /api/tenant/quick-prompts`, one document, no model); the screen never waits for it, so until it answers, and where the
 * tenant has the feature off, nothing is drawn.
 *
 * A tap never sends: `useSubmitMessage` is not used here at all. A follow-up opens the conversation it continues, at its newest message, with its words in
 * that conversation's composer (its draft, so a draft already there is kept and the words go after it) and the caret after them; any other prompt fills this
 * composer and focuses it.
 */
import { useCallback } from 'react';
import { useRecoilValue } from 'recoil';
import { useNavigate } from 'react-router-dom';
import { Compass, CornerDownRight, Hourglass } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import type { QuickPrompt } from '~/data-provider';
import { useGetStartupConfig, useQuickPromptsQuery } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import { useChatFormContext } from '~/Providers';
import { getDraft, setDraft } from '~/utils';
import { mainTextareaId } from '~/common';
import temporaryStore from '~/store/temporary';

const KINDS: Record<
  NonNullable<QuickPrompt['source']>,
  { label: TranslationKeys; Icon: LucideIcon }
> = {
  followup: { label: 'com_ui_quick_prompts_source_followup', Icon: CornerDownRight },
  related: { label: 'com_ui_quick_prompts_source_related', Icon: Compass },
  waiting: { label: 'com_ui_quick_prompts_source_waiting', Icon: Hourglass },
};

/** How long to wait for the opened conversation's composer to show its restored draft before giving up on focusing it. */
const FOCUS_WAIT_MS = 2000;

/** The opened conversation restores its draft a render or two after the route changes, so the caret is placed once the composer
 *  shows the words, after them, and never on the previous conversation's composer that is still mounted until then. */
function focusComposerAtEnd(text: string) {
  const startedAt = performance.now();
  const attempt = () => {
    const textarea = document.getElementById(mainTextareaId) as HTMLTextAreaElement | null;
    if (textarea != null && textarea.value.endsWith(text)) {
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      return;
    }
    if (performance.now() - startedAt < FOCUS_WAIT_MS) {
      requestAnimationFrame(attempt);
    }
  };
  requestAnimationFrame(attempt);
}

const ConversationStarters = () => {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { isAuthenticated } = useAuthContext();
  const { setValue } = useChatFormContext();
  const isTemporary = useRecoilValue(temporaryStore.isTemporary);
  const { data: startupConfig } = useGetStartupConfig();
  const enabled = isAuthenticated && startupConfig?.quickPromptsEnabled === true && !isTemporary;
  const { data, isError } = useQuickPromptsQuery(enabled);

  const fillComposer = useCallback(
    (text: string) => {
      setValue('text', text, { shouldDirty: true, shouldTouch: true });
      const textarea = document.getElementById(mainTextareaId) as HTMLTextAreaElement | null;
      textarea?.focus();
      // The caret goes after the words, where the person goes on typing.
      textarea?.setSelectionRange(text.length, text.length);
    },
    [setValue],
  );

  /** The conversation restores its own draft when it opens, so the words are written there first: nothing is sent. */
  const continueIn = useCallback(
    (conversationId: string, text: string) => {
      const held = getDraft(conversationId) ?? '';
      setDraft({ id: conversationId, value: held.trim() === '' ? text : `${held}\n${text}` });
      navigate(`/c/${conversationId}`);
      focusComposerAtEnd(text);
    },
    [navigate],
  );

  /* The empty cards held from the device's copy go when the head cannot be read: nothing is coming to fill them. */
  const prompts = enabled
    ? (data?.prompts ?? []).filter((prompt) => prompt.text !== '' || !isError)
    : [];
  if (prompts.length === 0) {
    return null;
  }

  const single = prompts.length === 1;
  return (
    // Keyed by the words: a set that did not change keeps its element and so does not fade in again.
    <div
      key={prompts.map((prompt) => prompt.text).join('\n')}
      role="group"
      aria-label={localize('com_ui_quick_prompts_label')}
      className={`motion-safe:animate-quick-prompts-fade mt-6 grid w-full grid-cols-1 gap-2 px-4 ${
        single
          ? 'max-w-md'
          : 'max-w-3xl sm:grid-cols-2 xl:max-w-4xl sm:[&>*:last-child:nth-child(odd)]:col-span-2'
      }`}
    >
      {prompts.map(({ text, source, origin, conversationId }, index) => {
        /* Kept on this device without its words (`components/Boot/bootCopy.ts`): its room, until the head answers. */
        if (text === '') {
          return (
            <div
              key={index}
              aria-hidden="true"
              data-testid="quick-prompt-room"
              className="border-border-light bg-surface-primary rounded-theme-control h-[5.25rem] border"
            />
          );
        }
        const kind = source != null ? KINDS[source] : undefined;
        const label = kind != null ? localize(kind.label) : null;
        const Icon = kind?.Icon;
        const followUp = source === 'followup' && conversationId != null && conversationId !== '';
        return (
          <button
            key={text}
            type="button"
            title={text}
            onClick={() => (followUp ? continueIn(conversationId, text) : fillComposer(text))}
            className="border-border-light bg-surface-primary hover:bg-surface-hover focus-visible:ring-ring-primary rounded-theme-control flex h-[5.25rem] min-w-0 cursor-pointer flex-col justify-center gap-1 border px-3 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none"
          >
            <span aria-hidden="true" className="text-text-primary line-clamp-2 text-sm font-medium">
              {text}
            </span>
            {label != null && (
              <span
                aria-hidden="true"
                className="text-text-secondary flex min-w-0 items-center gap-1.5 text-xs"
              >
                {Icon != null && <Icon className="size-3.5 shrink-0" />}
                <span className="shrink-0 font-medium">{label}</span>
                {origin != null && origin !== '' && (
                  <span className="min-w-0 truncate">· {origin}</span>
                )}
              </span>
            )}
            {/* The accessible name is the whole prompt, however much of it the card could show, its kind and where it comes from. */}
            <span className="sr-only">{[text, label, origin].filter(Boolean).join(', ')}</span>
          </button>
        );
      })}
    </div>
  );
};

export default ConversationStarters;
