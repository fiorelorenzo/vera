import { useState } from 'react';
import { ArrowRight, Check, CornerDownLeft } from 'lucide-react';
import {
  Alert,
  Button,
  Checkbox,
  ClaudeIcon,
  Dropdown,
  OpenAIMinimalIcon,
} from '@librechat/client';
import type { ReactNode } from 'react';
import type { OutsideRequest, OutsideReach } from './types';
import { apiBaseUrl } from 'librechat-data-provider';
import { formatDay } from '~/utils/format';
import useLang from '~/hooks/useLang';
import { useLocalize } from '~/hooks';

/** TENANT-ONLY. The screen an app that asks to come in lands a person on (docs/develop/outside-doors.md, rules S5, S11 and S12). */

const DAY_MS = 24 * 60 * 60 * 1000;

const LEVELS = {
  memory: {
    read: 'com_outside_level_read',
    write: 'com_outside_level_write',
  },
  connector: {
    read: 'com_outside_level_read',
    write: 'com_outside_level_write_no_send',
    send: 'com_outside_level_send',
  },
  voice: { open: 'com_outside_level_ask' },
} as const;

const FUNCTIONS = {
  memory: 'com_outside_function_memory',
  skills: 'com_outside_function_skills',
  projects: 'com_outside_function_projects',
} as const;

export function Page({ children, labelledBy }: { children: ReactNode; labelledBy?: string }) {
  return (
    <main className="bg-surface-tertiary flex min-h-dvh items-start justify-center overflow-y-auto px-3 py-6 sm:py-10">
      <section
        aria-labelledby={labelledBy}
        className="border-border-medium bg-surface-primary text-text-primary w-full max-w-md rounded-xl border p-4 text-sm sm:p-6"
      >
        {children}
      </section>
    </main>
  );
}

export function Title({ children }: { children: ReactNode }) {
  return (
    <h1 id="outside-title" className="text-center text-lg font-semibold text-balance break-words">
      {children}
    </h1>
  );
}

function Mark({ request }: { request: OutsideRequest }) {
  const { known, name } = request.app;
  let inside: ReactNode = '?';
  if (known) {
    inside =
      name === 'ChatGPT' ? (
        <OpenAIMinimalIcon className="size-6" />
      ) : (
        <ClaudeIcon className="size-6" />
      );
  }
  return (
    <div aria-hidden="true" className="mb-3 flex items-center justify-center gap-3">
      <span className="border-border-light grid size-11 place-items-center rounded-xl border text-lg font-semibold">
        {inside}
      </span>
      <ArrowRight className="text-text-secondary size-4" />
      <img src="assets/logo.svg" alt="" className="size-11 rounded-xl object-contain" />
    </div>
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h2 className="border-border-light text-text-secondary mt-5 border-b pb-1.5 text-xs font-semibold">
      {children}
    </h2>
  );
}

/** Where the person goes after answering, which is what tells one app from another. */
function Back({ request }: { request: OutsideRequest }) {
  const localize = useLocalize();
  const { known, local, host, publisher, name } = request.app;
  const notes: string[] = [];
  if (local) {
    notes.push(localize('com_outside_back_local_note'));
  }
  if (!known) {
    notes.push(localize('com_outside_back_claim', { name }));
    if (!local && publisher !== host) {
      notes.push(localize('com_outside_back_publisher', { publisher }));
    }
  } else if (!local) {
    notes.push(localize('com_outside_back_known_note'));
  }
  return (
    <div className="border-border-medium bg-surface-secondary mt-4 flex gap-2.5 rounded-lg border px-3 py-2.5">
      <CornerDownLeft aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <p className="min-w-0 break-words">
        {localize('com_outside_back')}{' '}
        <strong className="[overflow-wrap:anywhere]">
          {host ?? localize('com_outside_this_computer')}
        </strong>
        <span className="text-text-secondary block text-xs">{notes.join(' ')}</span>
      </p>
    </div>
  );
}

function Reach({ reach }: { reach: OutsideReach[] }) {
  const localize = useLocalize();
  const nameOf = ({ kind, name }: OutsideReach) => {
    if (kind === 'connector') {
      return name ?? '';
    }
    return kind === 'voice'
      ? localize('com_outside_function_voice', { name: name ?? '' })
      : localize(FUNCTIONS[kind]);
  };
  const levelOf = ({ kind, level }: OutsideReach) => {
    const table = LEVELS[kind === 'connector' || kind === 'voice' ? kind : 'memory'];
    return localize(table[level as keyof typeof table]);
  };
  if (reach.length === 0) {
    return (
      <p className="mt-3">
        <strong>{localize('com_outside_nothing')}</strong> {localize('com_outside_nothing_later')}
      </p>
    );
  }
  return (
    <>
      <ul>
        {reach.map((each) => (
          <li key={each.id} className="flex gap-2.5 pt-2.5">
            <Check aria-hidden="true" className="text-status-success mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words">
              <span className="block font-medium">{nameOf(each)}</span>
              <span className="text-text-secondary block text-xs">{levelOf(each)}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-3">
        <strong>{localize('com_outside_no_asking')}</strong>{' '}
        {reach.some((each) => each.kind === 'voice') && `${localize('com_outside_voice_asks')} `}
        {localize('com_outside_later')}
      </p>
    </>
  );
}

export default function ConsentScreen({
  request,
  product,
  busy,
  failed,
  onDecide,
  onSwitch,
}: {
  request: OutsideRequest;
  product: string;
  busy: boolean;
  failed: boolean;
  onDecide: (answer: { accept: boolean; days?: number; confirmed?: boolean }) => void;
  onSwitch: () => void;
}) {
  const localize = useLocalize();
  const lang = useLang();
  const { app, person, allowed, reach = [], days, previousEnded } = request;
  const [chosen, setChosen] = useState<number>(days?.default ?? 1);
  const [confirmed, setConfirmed] = useState(false);
  const day = (value: number | string) => formatDay(value, lang, { year: 'always' });
  const until = (count: number) =>
    localize('com_outside_until_days', { count, date: day(Date.now() + count * DAY_MS) });
  const address = app.host ?? app.publisher;

  let title = localize('com_outside_title', { app: app.name, product });
  if (!app.known) {
    title = localize('com_outside_title_unknown', { product });
  } else if (previousEnded) {
    title = localize('com_outside_title_again', { app: app.name, product });
  }

  const refuse = (
    <Button
      type="button"
      variant={app.known || !allowed ? 'outline' : 'primary'}
      className="h-10 flex-1"
      disabled={busy}
      onClick={() => onDecide({ accept: false })}
    >
      {localize(allowed ? 'com_outside_refuse' : 'com_outside_back_to_app')}
    </Button>
  );
  const accept = (
    <Button
      type="button"
      variant={app.known ? 'submit' : 'outline'}
      className="h-10 flex-1"
      disabled={busy || (!app.known && !confirmed)}
      onClick={() => onDecide({ accept: true, days: chosen, confirmed })}
    >
      {localize(previousEnded ? 'com_outside_accept_again' : 'com_outside_accept')}
    </Button>
  );

  return (
    <Page labelledBy="outside-title">
      <Mark request={request} />
      <Title>{title}</Title>
      <p className="text-text-secondary mt-1 text-center break-words">
        {localize('com_outside_you_are', { name: person.name })}{' '}
        <Button type="button" variant="hyperlink" size="bare" className="inline" onClick={onSwitch}>
          {localize('com_outside_not_you')}
        </Button>
      </p>
      <Back request={request} />

      {!allowed && (
        <Alert variant="warning" className="mt-3">
          <p>{localize('com_outside_not_allowed', { product })}</p>
        </Alert>
      )}
      {allowed && previousEnded && (
        <Alert variant="info" className="mt-3">
          <p>
            <strong>{localize('com_outside_ended', { date: day(previousEnded) })}</strong>{' '}
            {localize('com_outside_ended_again')}
          </p>
        </Alert>
      )}
      {allowed && !app.known && (
        <Alert variant="error" className="mt-3">
          <p>
            <strong>{localize('com_outside_unknown_lead')}</strong>{' '}
            {localize(app.local ? 'com_outside_unknown_local' : 'com_outside_unknown', {
              address,
            })}
          </p>
        </Alert>
      )}
      {allowed && app.local && (
        <Alert variant="warning" className="mt-3">
          <p>
            <strong>{localize('com_outside_local_lead')}</strong>{' '}
            {localize('com_outside_local', { product })}
          </p>
        </Alert>
      )}

      {allowed && days && (
        <>
          <SectionTitle>
            {localize(app.known ? 'com_outside_reach' : 'com_outside_reach_unknown')}
          </SectionTitle>
          <Reach reach={reach} />
          <SectionTitle>{localize('com_outside_until')}</SectionTitle>
          <Dropdown
            variant="field"
            ariaLabel={localize('com_outside_until')}
            className="mt-2.5"
            triggerClassName="w-full"
            sizeClasses="w-full"
            value={String(chosen)}
            onChange={(value) => setChosen(Number(value))}
            options={days.options.map((count) => ({ value: String(count), label: until(count) }))}
          />
          {!app.known && (
            <label className="mt-4 flex cursor-pointer items-start gap-2.5">
              <Checkbox
                className="mt-0.5"
                checked={confirmed}
                onCheckedChange={(state) => setConfirmed(state === true)}
                aria-labelledby="outside-confirm"
              />
              <span id="outside-confirm" className="min-w-0 font-medium break-words">
                {localize('com_outside_confirm', { address })}
              </span>
            </label>
          )}
        </>
      )}

      {failed && (
        <Alert variant="error" className="mt-3">
          <p role="alert">{localize('com_outside_failed')}</p>
        </Alert>
      )}
      {allowed && days && (
        <p className="text-text-secondary mt-4 text-xs">
          {localize('com_outside_close_later')}{' '}
          <a
            className="underline"
            href={`${apiBaseUrl()}/settings?area=who-is-in`}
            target="_blank"
            rel="noreferrer"
          >
            {localize('com_who_title')}
          </a>
          .
        </p>
      )}
      <div className="mt-6 flex flex-wrap gap-2">
        {/* The one that is safe to press comes last for an app nobody knows, where a thumb rests. */}
        {!allowed && refuse}
        {allowed && app.known && (
          <>
            {refuse}
            {accept}
          </>
        )}
        {allowed && !app.known && (
          <>
            {accept}
            {refuse}
          </>
        )}
      </div>
    </Page>
  );
}
