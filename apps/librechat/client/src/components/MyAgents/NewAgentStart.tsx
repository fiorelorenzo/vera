/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("From one sentence").
 *
 * The first page of a new agent: Vera asks what it should take care of, and one sentence opens the sheet filled in, with
 * nothing created. A copy of an agent of their own and the sheet by hand are one press away. The words typed are kept for
 * the tab through any failure and a reload, and leaving the page stops the preparing.
 */
import { useEffect, useId, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ArrowUp, ChevronDown } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import TextareaAutosize from 'react-textarea-autosize';
import { Button, DropdownPopup, Spinner } from '@librechat/client';
import type { AgentRefusal, OwnAgent, VeraData } from '~/data-provider';
import type { TranslationKeys } from '~/hooks';
import { keepSheet, sheetKey } from './sheetStorage';
import { useAuthContext, useLocalize } from '~/hooks';
import { prepareOwnAgent } from '~/data-provider';
import { LIMITS } from './sheetWords';
import { useLiveAnnouncer } from '~/Providers';
import { EMPTY_FIELDS } from './AgentSheet';
import { Face } from '~/components/Face';
import useVeraFace from './useVeraFace';

/** The head refuses a longer one. */
const SENTENCE_MAX = 2000;

/** Why nothing was prepared and the sheet did not open, by the head's code. */
const PROBLEMS: Partial<Record<string, TranslationKeys>> = {
  draft_limit: 'com_own_agents_start_limit',
  draft_busy: 'com_own_agents_start_busy',
  agent_limit: 'com_own_agents_err_agent_limit',
};

export default function NewAgentStart({
  agents,
  vera,
}: {
  /** The person's own agents, any of which a new one may start from. */
  agents: OwnAgent[];
  vera: VeraData | undefined;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const ids = useId();
  const { user } = useAuthContext();
  const { faceStyle, look } = useVeraFace(vera);
  const { announcePolite } = useLiveAnnouncer();
  const key = sheetKey(user?.id, 'sentence');
  const [text, setText] = useState(() => sessionStorage.getItem(key) ?? '');
  const [menuOpen, setMenuOpen] = useState(false);
  const leaving = useRef<AbortController>();
  useEffect(() => () => leaving.current?.abort(), []);

  const prepare = useMutation(({ sentence, signal }: { sentence: string; signal: AbortSignal }) =>
    prepareOwnAgent(sentence, signal),
  );
  const preparing = prepare.isLoading;
  const failure = prepare.error as { response?: { data?: AgentRefusal } } | null;
  const problem = prepare.isError
    ? (PROBLEMS[failure?.response?.data?.code ?? ''] ?? 'com_own_agents_start_failed')
    : null;

  const type = (words: string) => {
    setText(words);
    sessionStorage.setItem(key, words);
  };

  const send = () => {
    const sentence = text.trim();
    if (!sentence || preparing) {
      return;
    }
    leaving.current = new AbortController();
    prepare.mutate(
      { sentence, signal: leaving.current.signal },
      {
        /* Not called once the page is left. */
        onSuccess: ({ sheet, asked, failed }) => {
          keepSheet(sheetKey(user?.id, 'new'), {
            version: '',
            base: EMPTY_FIELDS,
            values: sheet,
            prepared: { failed, asked },
          });
          sessionStorage.removeItem(key);
          announcePolite({
            message: localize(failed ? 'com_own_agents_prepare_failed' : 'com_own_agents_prepared'),
            isStatus: true,
          });
          navigate('/agents/new?sheet=1', { replace: true, state: { opened: true } });
        },
      },
    );
  };

  return (
    <div className="flex flex-col" data-testid="new-agent-start">
      <h2 className="border-border-medium border-b pb-3 text-xl font-semibold tracking-tight max-md:hidden">
        {localize('com_own_agents_new')}
      </h2>
      <div className="mx-auto flex w-full max-w-[35rem] flex-col gap-4 py-4 md:py-10">
        <div className="flex items-center gap-3 max-md:flex-col max-md:text-center">
          {look ? (
            <Face
              look={look}
              faceStyle={faceStyle}
              expression={preparing ? 'thinking' : 'idle'}
              still={!preparing}
              className="size-12 shrink-0 max-md:size-20"
            />
          ) : null}
          <div className="min-w-0">
            <h3
              id={`${ids}-question`}
              data-sheet-heading=""
              tabIndex={-1}
              className="text-xl font-semibold tracking-tight"
            >
              {localize('com_own_agents_start_question')}
            </h3>
            <p className="text-text-secondary text-sm max-md:hidden">
              {localize('com_own_agents_start_hint')}
            </p>
          </div>
        </div>
        <form
          className="border-border-medium bg-surface-primary focus-within:ring-ring-primary flex items-end gap-2 rounded-2xl border p-2 focus-within:ring-2"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          <TextareaAutosize
            value={text}
            readOnly={preparing}
            maxLength={SENTENCE_MAX}
            minRows={3}
            maxRows={10}
            aria-labelledby={`${ids}-question`}
            aria-describedby={`${ids}-note`}
            placeholder={localize('com_own_agents_start_placeholder')}
            className="text-text-primary read-only:text-text-secondary min-w-0 flex-1 resize-none self-stretch bg-transparent px-2 py-1.5 text-base outline-none"
            onChange={(event) => type(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send();
              }
            }}
          />
          <Button
            type="submit"
            size="icon"
            className="size-9 shrink-0 max-md:size-11"
            disabled={!text.trim() || preparing}
            aria-label={localize('com_own_agents_start_send')}
          >
            {preparing ? (
              <Spinner className="size-4" />
            ) : (
              <ArrowUp className="size-4" aria-hidden="true" />
            )}
          </Button>
        </form>
        <p id={`${ids}-note`} role="status" className="text-text-secondary text-sm">
          {localize(preparing ? 'com_own_agents_start_preparing' : 'com_own_agents_start_promise')}
        </p>
        {problem ? (
          <p role="alert" className="text-text-destructive text-sm">
            {localize(problem, { max: LIMITS.agents })}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2 max-md:justify-center">
          {agents.length > 0 ? (
            <DropdownPopup
              portal
              menuId={`${ids}-from`}
              focusLoop
              unmountOnHide
              isOpen={menuOpen}
              setIsOpen={setMenuOpen}
              items={agents.map((agent) => ({
                id: agent.id,
                label: agent.name,
                onClick: () => {
                  /* A press asks for a copy of it as it is now. */
                  sessionStorage.removeItem(sheetKey(user?.id, `from:${agent.id}`));
                  navigate(`/agents/new?from=${agent.id}`);
                },
              }))}
              trigger={
                <Ariakit.MenuButton
                  render={<Button type="button" variant="outline" className="min-h-11" />}
                >
                  {localize('com_own_agents_start_from')}
                  <ChevronDown aria-hidden="true" className="size-4" />
                </Ariakit.MenuButton>
              }
            />
          ) : null}
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            /* In the question's place, so that Back does not lead to it and from there to the sheet again. */
            onClick={() =>
              navigate('/agents/new?sheet=1', { replace: true, state: { opened: true } })
            }
          >
            {localize('com_own_agents_start_manual')}
          </Button>
        </div>
      </div>
    </div>
  );
}
