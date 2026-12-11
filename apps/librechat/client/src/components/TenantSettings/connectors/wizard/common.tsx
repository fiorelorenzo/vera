import { useCallback, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { Circle, CircleCheck, CircleMinus, CircleX } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { InlineMark } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import { textOf } from '../../labels';
import type { Localized } from '../../types';
import { defaultVoiceIds } from '../ops';
import { TEST_CODES } from '../TestResult';
import { errorCode, errorStatus, problemText, useUndo } from '../../useTenantSettings';
import { usePersonalScope } from '../../personalScope';
import type { Lines } from './api';

/** The address parameters a wizard keeps its place in (never a secret: a key, a client secret or a code is only ever in a field). */
export const WIZARD_KEYS = [
  'add',
  'step',
  'catalog',
  'server',
  'url',
  'title',
  'access',
  'voice',
  'job',
  'job2',
  'commit',
  'later',
  'scope',
  'free',
  'ask',
  // The Google account wizard (LOR-800): the account's address and short name, and the sign-in flow's id (not secret: it names a flow the service holds).
  'email',
  'label',
  'flow',
] as const;

/**
 * What a person left a wizard on, kept for the session so leaving the area and coming back resumes (the same address parameters). The
 * Connections page keeps its own, so a wizard left open there does not open in Settings, nor the other way round.
 */
const REMEMBERED = 'tenant-settings:connector-wizard';
const REMEMBERED_PERSONAL = 'connections:connector-wizard';

export const rememberedWizard = (personal = false): string | null => {
  try {
    return window.sessionStorage.getItem(personal ? REMEMBERED_PERSONAL : REMEMBERED);
  } catch {
    return null;
  }
};

export const rememberWizard = (search: string | null, personal = false) => {
  try {
    const key = personal ? REMEMBERED_PERSONAL : REMEMBERED;
    if (search === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, search);
  } catch {
    // A browser that keeps no session storage just does not resume after leaving the area.
  }
};

/**
 * The wizard's place in the address: `patch` changes some parameters and leaves the rest (a `null` removes one), replacing the history
 * entry so Back leaves the wizard instead of walking its steps. The parameters that name the wizard are remembered for the session.
 */
export function useWizardParams() {
  const personal = usePersonalScope();
  const [params, setParams] = useSearchParams();
  // The router computes a functional update from the parameters of the render that made it: a call from an answer that arrives
  // later, or two in a row, would write over the other. The address is kept here, as of the latest change, and written whole.
  const latest = useRef(params);
  latest.current = params;
  const write = useCallback(
    (change: (next: URLSearchParams) => void) => {
      const next = new URLSearchParams(latest.current);
      change(next);
      latest.current = next;
      setParams(next, { replace: true });
    },
    [setParams],
  );
  const patch = useCallback(
    (changes: Record<string, string | string[] | null>) =>
      write((next) => {
        for (const [name, value] of Object.entries(changes)) {
          next.delete(name);
          if (Array.isArray(value)) {
            // A list is repeated; an empty one is one empty value, so "none chosen" is told from "never touched".
            for (const each of value.length > 0 ? value : ['']) next.append(name, each);
          } else if (value !== null) next.set(name, value);
        }
      }),
    [write],
  );
  const text = WIZARD_KEYS.flatMap((name) =>
    params.getAll(name).map((value) => `${name}=${encodeURIComponent(value)}`),
  ).join('&');
  useEffect(() => {
    if (params.has('add')) rememberWizard(text, personal);
  }, [params, text, personal]);
  /** Leaves the wizard: its parameters go and so does what was remembered. */
  const leave = useCallback(() => {
    rememberWizard(null, personal);
    write((next) => {
      for (const name of WIZARD_KEYS) next.delete(name);
    });
  }, [write, personal]);
  return { params, patch, leave, setParams };
}

/**
 * Takes back the change a failed apply left saved (the brief: failed with Try again and Undo). The commit is the revision the change
 * made, kept in the address so it survives the head's restart; the undo is a job of its own, followed in the page's foot. `undefined`
 * when no change was sent from this page.
 */
export function useUndoChange(
  commit: string | null,
  onJob: ((id: string) => void) | undefined,
  leave: () => void,
  onError: (message: string) => void,
): (() => void) | undefined {
  const undo = useUndo();
  if (commit === null || commit === '') return undefined;
  return () =>
    undo.mutate(
      { commit },
      {
        onSuccess: (result) => {
          if (result.job) onJob?.(result.job.id);
          leave();
        },
        onError: (error) => onError(problemText(error)),
      },
    );
}

/**
 * What a refused add says, in words the person can act on. On the Connections page a name already taken (by a connector of the
 * installation or of someone else, which the page cannot show) is answered by asking for another name, and a person none of whose voices can
 * carry the connector is told so; a stale revision asks to add again; anything else is the service's own sentence.
 */
export function addFailureText(
  localize: ReturnType<typeof useLocalize>,
  error: unknown,
  personal: boolean,
): string {
  const status = errorStatus(error);
  const code = errorCode(error);
  if (personal && status === 409 && code === 'name_taken') {
    return localize('com_connections_name_taken');
  }
  if (personal && code === 'no_voice') return localize('com_connections_no_voice');
  if (status === 409) return localize('com_tenant_settings_cw_conflict');
  return problemText(error) || localize('com_tenant_settings_error');
}

/** Whether the service refused the add because the server name is taken (a person's page offers the next free name). */
export const nameTaken = (error: unknown): boolean =>
  errorStatus(error) === 409 && errorCode(error) === 'name_taken';

/** The voices ticked: what the address says once the person has touched the list, else the default (never a client's voice). */
export function chosenVoices(
  params: URLSearchParams,
  voices: Array<Record<string, any>>,
  servers: Array<Record<string, any>>,
): string[] {
  if (!params.has('voice')) return defaultVoiceIds(voices, servers);
  const known = new Set(voices.map((voice) => String(voice.id)));
  return params.getAll('voice').filter((id) => known.has(id));
}

/** A text the catalog gives in both languages, in the person's. */
export const pick = (value: Localized | undefined, lang: string): string =>
  textOf(value ?? '', lang);

/** The catalog's lines (a few sentences of how), in the person's language. */
export function linesOf(lines: Lines | undefined, lang: string): string[] {
  const own = lang.startsWith('it') ? lines?.it : lines?.en;
  return own ?? lines?.en ?? lines?.it ?? [];
}

/**
 * What a failed line says, from the code the service named. These read for a person adding a connector (the brief's failure table), so
 * three of them say it differently from the connection test of a connector already saved.
 */
const WIZARD_CODES: Record<string, TranslationKeys> = {
  blocked: 'com_tenant_settings_cw_code_blocked',
  bad_key: 'com_tenant_settings_cw_code_refused',
  auth: 'com_tenant_settings_cw_code_refused',
  not_mcp: 'com_tenant_settings_cw_code_not_mcp',
  not_speaking: 'com_tenant_settings_cw_code_not_mcp',
};

export function codeKey(code: string | undefined): TranslationKeys | undefined {
  if (!code) return undefined;
  return WIZARD_CODES[code] ?? TEST_CODES[code];
}

/** A key that cannot be sent: a line break or a control character in it (a copy with its trailing newline is trimmed first). */
export const keyHasBadCharacter = (key: string): boolean =>
  Array.from(key.trim()).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });

export type LineState = 'ok' | 'bad' | 'wait' | 'busy' | 'skip';

const LINE_ICON = {
  ok: CircleCheck,
  bad: CircleX,
  wait: Circle,
  busy: Circle,
  skip: CircleMinus,
} as const;

const LINE_WORD: Record<LineState, TranslationKeys> = {
  ok: 'com_tenant_settings_cw_line_ok',
  bad: 'com_tenant_settings_cw_line_bad',
  wait: 'com_tenant_settings_cw_line_wait',
  busy: 'com_tenant_settings_cw_line_busy',
  skip: 'com_tenant_settings_cw_line_skip',
};

/** One line of a live checklist: a tick, a cross, a spinner or a quiet circle, and its words, so a state is never colour alone. */
export function Line({
  state,
  text,
  children,
}: {
  state: LineState;
  text: string;
  children?: ReactNode;
}) {
  const localize = useLocalize();
  const Icon = LINE_ICON[state];
  return (
    <li className="flex items-start gap-2" data-state={state}>
      {state === 'busy' ? (
        <InlineMark className="text-text-secondary mt-0.5 shrink-0" />
      ) : (
        <Icon
          aria-hidden="true"
          className={cn(
            'mt-0.5 h-4 w-4 shrink-0',
            state === 'ok' && 'text-status-success',
            state === 'bad' && 'text-status-error',
            (state === 'wait' || state === 'skip') && 'text-text-secondary',
          )}
        />
      )}
      <span className="min-w-0">
        <span className={state === 'wait' || state === 'skip' ? 'text-text-secondary' : undefined}>
          <span className="sr-only">{localize(LINE_WORD[state])} </span>
          {text}
        </span>
        {children ? <span className="text-text-primary block text-xs">{children}</span> : null}
      </span>
    </li>
  );
}
