import { useEffect, useId, useRef, useState } from 'react';
import type { ClipboardEvent, ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, CONTROL, FormRow } from '../../ui';
import { Line, codeKey, keyHasBadCharacter } from './common';

/** How long after the last keystroke a typed key is checked. A pasted one is checked at once. */
export const KEY_CHECK_DELAY_MS = 1000;

export type KeyVerdict =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'ok'; tools?: number }
  | { state: 'bad'; code?: string; status?: number; reason?: string };

/** What a check of the key answers; it never throws, a failure is a `bad` verdict. */
export type KeyRun = (
  key: string,
) => Promise<
  { ok: true; tools?: number } | { ok: false; code?: string; status?: number; reason?: string }
>;

/**
 * The check of a key as it is typed: after a paste at once, after typing a second after the last key. Only the answer of the key as it
 * stands now counts (an older request that comes back late is dropped). The key itself is the caller's: this keeps only the verdict.
 */
export function useKeyCheck(run: KeyRun, key: string) {
  const [verdict, setVerdict] = useState<KeyVerdict>({ state: 'idle' });
  const latest = useRef(0);
  const checked = useRef<string | null>(null);
  const runRef = useRef(run);
  runRef.current = run;

  const check = (value: string) => {
    const typed = value.trim();
    if (typed === '' || checked.current === typed) return;
    if (keyHasBadCharacter(typed)) {
      checked.current = typed;
      setVerdict({ state: 'bad', code: 'bad_key_chars' });
      return;
    }
    checked.current = typed;
    latest.current += 1;
    const mine = latest.current;
    setVerdict({ state: 'checking' });
    runRef
      .current(typed)
      .then((answer) => {
        if (mine !== latest.current) return;
        setVerdict(
          answer.ok
            ? { state: 'ok', tools: answer.tools }
            : { state: 'bad', code: answer.code, status: answer.status, reason: answer.reason },
        );
      })
      .catch(() => {
        if (mine === latest.current) setVerdict({ state: 'bad' });
      });
  };

  useEffect(() => {
    const typed = key.trim();
    if (typed === '') {
      latest.current += 1;
      checked.current = null;
      setVerdict({ state: 'idle' });
      return undefined;
    }
    if (checked.current === typed) return undefined;
    // Typing again drops what the last key was told.
    setVerdict((now) => (now.state === 'idle' ? now : { state: 'idle' }));
    const timer = setTimeout(() => check(typed), KEY_CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [key]);

  /** Forget the verdict (the key was cleared by the page, or the choice it was for changed). */
  const reset = () => {
    latest.current += 1;
    checked.current = null;
    setVerdict({ state: 'idle' });
  };

  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData?.getData('text') ?? '';
    if (pasted.trim() !== '') check(pasted);
  };

  return { verdict, onPaste, reset };
}

/** The words of what a key check found, with the key never in them. */
export function KeyVerdictLine({ verdict }: { verdict: KeyVerdict }) {
  const localize = useLocalize();
  if (verdict.state === 'idle') return null;
  if (verdict.state === 'checking') {
    return (
      <ul aria-live="polite" className="text-sm">
        <Line state="busy" text={localize('com_tenant_settings_cw_key_checking')} />
      </ul>
    );
  }
  if (verdict.state === 'ok') {
    return (
      <Callout icon tone="ok" role="status">
        {verdict.tools === undefined
          ? localize('com_tenant_settings_cw_key_ok')
          : localize('com_tenant_settings_cw_key_ok_tools', { count: verdict.tools })}
      </Callout>
    );
  }
  const known = verdict.code === 'bad_key_chars' ? undefined : codeKey(verdict.code);
  let words = verdict.reason || localize('com_tenant_settings_cw_key_unknown');
  if (verdict.code === 'bad_key_chars') {
    words = localize('com_tenant_settings_connectors_test_code_bad_key');
  } else if (known) {
    words = localize(known, { status: verdict.status ?? '' });
  }
  return (
    <Callout icon tone="warn" role="status">
      {words}
    </Callout>
  );
}

/**
 * A key typed once into a password field and checked as it is pasted. The value is the wizard's to hold (it is sent once, by the Add);
 * this component only draws it, and the verdict of its check, and never writes it anywhere.
 */
export function KeyField({
  label,
  help,
  value,
  onChange,
  verdict,
  onPaste,
  guide,
  link,
}: {
  label: string;
  help?: string;
  value: string;
  onChange: (next: string) => void;
  verdict: KeyVerdict;
  onPaste: (event: ClipboardEvent<HTMLInputElement>) => void;
  /** The lines of how to get one. */
  guide?: string[];
  /** Where the key lives: the service's own page for it. */
  link?: { href: string; label: string };
}) {
  const localize = useLocalize();
  const id = useId();
  const body: ReactNode = guide && guide.length > 0 && (
    <ol className="text-text-secondary list-decimal space-y-1 pl-5 text-sm">
      {guide.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ol>
  );
  return (
    <div className="flex flex-col gap-3">
      {link ? (
        <a
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-1.5 self-start text-sm font-medium underline underline-offset-2"
        >
          {link.label}
          <ExternalLink aria-hidden="true" className="h-4 w-4" />
          <span className="sr-only">{localize('com_tenant_settings_cw_new_tab')}</span>
        </a>
      ) : null}
      {body}
      <FormRow label={label} htmlFor={id} help={help}>
        <Input
          id={id}
          className={CONTROL}
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={value}
          aria-describedby={help ? `${id}-help` : undefined}
          onPaste={onPaste}
          onChange={(event) => onChange(event.target.value)}
        />
      </FormRow>
      <div aria-live="polite">
        <KeyVerdictLine verdict={verdict} />
      </div>
    </div>
  );
}
