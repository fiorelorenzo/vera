/**
 * The door to the connector wizards for a person's own connections: which one the address asks for, how the address opens one,
 * and the wizard itself. The Connections page and the first minutes' third screen are two places it opens in; the wizard keeps
 * its place in the address of whichever page holds it, so a reload or a sign-in that left the page comes back to it.
 */
import { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ConnectWizard } from '~/components/TenantSettings/connectors/ConnectWizard';
import { CustomWizard } from '~/components/TenantSettings/connectors/CustomWizard';
import { isHostedAccount } from '~/components/TenantSettings/labels';
import {
  WIZARD_KEYS,
  rememberedWizard,
} from '~/components/TenantSettings/connectors/wizard/common';
import type { ConnectionsState } from '~/components/TenantSettings/types';

export type Door = 'supported' | 'custom';

/** The wizard the address asks for, or `null`. */
export function doorOf(params: URLSearchParams, state: ConnectionsState): Door | null {
  // A wizard opens on a connector the person already has (a sign-in, an unfinished one) without holding the right to add.
  const reachable = new Set([...state.mine, ...state.signIns]);
  const asked = params.get('add');
  const onServer = reachable.has(params.get('server') ?? '');
  if (asked === 'supported' && (state.may.supported || onServer)) return 'supported';
  if (asked === 'custom' && (state.may.custom || onServer)) return 'custom';
  return null;
}

/** `current` with the wizard `which` open, starting where `extra` says. */
export function wizardAddress(
  current: URLSearchParams,
  which: Door,
  extra: Record<string, string> = {},
): URLSearchParams {
  const next = new URLSearchParams(current);
  for (const name of WIZARD_KEYS) next.delete(name);
  next.set('add', which);
  next.set('step', which === 'supported' ? 'choose' : 'address');
  for (const [name, value] of Object.entries(extra)) next.set(name, value);
  return next;
}

/**
 * Where a connector reopened from its row starts: a Google account at its sign-in, any other at its check (the Check step is
 * where a sign-in is).
 */
export function reopenDoor(state: ConnectionsState, name: string): [Door, Record<string, string>] {
  const servers: Array<Record<string, any>> = state.config.servers ?? [];
  const server = servers.find((each) => String(each.name) === name);
  if (server && isHostedAccount(server)) {
    return ['supported', { catalog: 'google-workspace', server: name, step: 'signin' }];
  }
  const which = state.may.custom && !state.may.supported ? 'custom' : 'supported';
  return [which, { step: 'check', server: name }];
}

/** Coming back with a wizard left open (the person went to another page, or reloaded) resumes it. */
export function useResumeWizard() {
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (params.has('add')) return;
    const saved = rememberedWizard(true);
    if (!saved) return;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        new URLSearchParams(saved).forEach((value, name) => next.append(name, value));
        return next;
      },
      { replace: true },
    );
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** The wizard behind `door`, in the place of what opened it. */
export function DoorWizard({
  door,
  state,
  lang,
  onByAddress,
  onJob,
}: {
  door: Door;
  state: ConnectionsState;
  lang: string;
  /** Opens the by-address wizard; offered to a person who may add by address. */
  onByAddress: () => void;
  onJob: (id: string) => void;
}) {
  return door === 'supported' ? (
    <ConnectWizard
      state={state}
      lang={lang}
      onByAddress={state.may.custom ? onByAddress : undefined}
      onJob={onJob}
    />
  ) : (
    <CustomWizard state={state} lang={lang} onJob={onJob} />
  );
}
